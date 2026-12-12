import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { RedisService } from '../redis/redis.service';
import { resolveCandidateIdentity } from '../services/learner_identity.service';
import { requireStaffRole, StaffJwtPayload } from '../middleware/rbac.middleware';
import { sendInternalError } from '../services/http_errors';

/**
 * Peer community: study circles by exam track and level.
 *
 * - Learners join up to 3 circles (one is suggested from their track + battle rating).
 * - Each circle has a weekly leaderboard (correct practice answers + correct exam
 *   answers since Saturday 00:00 Asia/Dhaka) and a "peers near your level" list
 *   (members within ±150 of your battle rating, active in the last 14 days).
 * - Learners challenge a peer to a live 1v1: the app creates a private battle room on
 *   battle-service and sends its room code here; the peer has CHALLENGE_WINDOW_SECONDS
 *   to accept (the room closes at 90 s) or decline.
 *
 * Privacy (learners are often minors): peers see first name + initial, circle,
 * level band and weekly points only. No free-text chat between learners.
 */

export const MAX_CIRCLES = 3;
export const PEER_WINDOW = 150;
export const DEFAULT_RATING = 1200;
/**
 * Challenges are live: the challenger waits in a private battle room, and
 * battle-service closes an unfilled room after 90 s. Expire a little earlier so
 * an accepted challenge always lands in an open room.
 */
export const CHALLENGE_WINDOW_SECONDS = 85;

export type LevelBand = 'foundation' | 'core' | 'advanced';
export function levelBand(rating: number): LevelBand {
  if (rating < 1100) return 'foundation';
  if (rating < 1350) return 'core';
  return 'advanced';
}

/** "Nusrat Jahan" → "Nusrat J." ; empty → "Learner". */
export function publicName(fullName: string | null | undefined): string {
  const parts = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Learner';
  const first = parts[0].slice(0, 20);
  return parts.length > 1 ? `${first} ${parts[parts.length - 1][0].toUpperCase()}.` : first;
}

/** Start of the current week (Saturday 00:00 in Asia/Dhaka, UTC+6) as an ISO string. */
export function weekStartDhaka(now = new Date()): string {
  const dhaka = new Date(now.getTime() + 6 * 3600_000);
  const daysSinceSat = (dhaka.getUTCDay() + 1) % 7; // Sat=0 … Fri=6
  const start = Date.UTC(dhaka.getUTCFullYear(), dhaka.getUTCMonth(), dhaka.getUTCDate() - daysSinceSat) - 6 * 3600_000;
  return new Date(start).toISOString();
}

const TRACKS = ['engineering', 'medical', 'du_science', 'du_business', 'du_arts', 'private_university', 'hsc'] as const;

const CircleSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{3,60}$/),
  name: z.string().trim().min(3).max(80),
  nameBn: z.string().trim().max(80).optional(),
  track: z.enum(TRACKS),
  levelBand: z.enum(['foundation', 'core', 'advanced']),
  description: z.string().trim().max(300).default(''),
  isActive: z.boolean().default(true),
});

const ChallengeSchema = z.object({
  toUserId: z.string().uuid(),
  circleId: z.string().uuid(),
  roomCode: z.string().trim().regex(/^[A-Za-z0-9-]{4,40}$/),
});

async function learnerId(req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const who = await resolveCandidateIdentity(req);
  if (!who.userId) {
    await reply.status(who.statusCode ?? 401).send({ error: who.error ?? 'Sign in to join study circles.' });
    return null;
  }
  return who.userId;
}

export const communityRoutes: FastifyPluginAsync<{ db: Pool; redis: RedisService }> = async (app: FastifyInstance, opts) => {
  const { db } = opts;

  const ratingOf = async (userId: string): Promise<number> => {
    const r = await db.query('SELECT rating FROM public.battle_ratings WHERE user_id = $1::uuid LIMIT 1', [userId]).catch(() => ({ rows: [] as any[] }));
    const n = Number(r.rows[0]?.rating);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_RATING;
  };

  const isMember = async (circleId: string, userId: string) =>
    (await db.query('SELECT 1 FROM public.study_circle_members WHERE circle_id = $1::uuid AND user_id = $2::uuid', [circleId, userId])).rowCount === 1;

  // ---- Learner -------------------------------------------------------------

  app.get('/api/v1/community/circles', async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    try {
      const [rating, profile] = await Promise.all([
        ratingOf(userId),
        db.query('SELECT target_track FROM public.users WHERE id = $1::uuid', [userId]).catch(() => ({ rows: [] as any[] })),
      ]);
      const band = levelBand(rating);
      const res = await db.query(
        `SELECT c.id, c.slug, c.name, c.name_bn AS "nameBn", c.track, c.level_band AS "levelBand", c.description,
                (SELECT COUNT(*)::int FROM public.study_circle_members m WHERE m.circle_id = c.id) AS "memberCount",
                EXISTS (SELECT 1 FROM public.study_circle_members m WHERE m.circle_id = c.id AND m.user_id = $1::uuid) AS "joined"
           FROM public.study_circles c WHERE c.is_active ORDER BY c.track, c.level_band, c.name`,
        [userId],
      );
      const track = profile.rows[0]?.target_track ?? null;
      const circles = res.rows.map((c) => ({ ...c, recommended: c.levelBand === band && (!track || c.track === track || c.track === 'hsc') }));
      return reply.send({ success: true, myRating: rating, myBand: band, maxCircles: MAX_CIRCLES, circles });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/community/circles/:id/join', async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`circles:${userId}`]);
      const c = await client.query('SELECT id FROM public.study_circles WHERE id = $1::uuid AND is_active', [req.params.id]);
      if (!c.rows[0]) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'Circle not found.' });
      }
      const n = await client.query('SELECT COUNT(*)::int AS n FROM public.study_circle_members WHERE user_id = $1::uuid', [userId]);
      if (n.rows[0].n >= MAX_CIRCLES) {
        await client.query('ROLLBACK');
        return reply.status(409).send({ error: `You can be in ${MAX_CIRCLES} circles. Leave one to join another.` });
      }
      await client.query(
        'INSERT INTO public.study_circle_members (circle_id, user_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING',
        [req.params.id, userId],
      );
      await client.query('COMMIT');
      return reply.send({ success: true });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      return sendInternalError(reply, err);
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/community/circles/:id/leave', async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    try {
      await db.query('DELETE FROM public.study_circle_members WHERE circle_id = $1::uuid AND user_id = $2::uuid', [req.params.id, userId]);
      return reply.send({ success: true });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // Circle detail: weekly leaderboard + peers near my level. Members only.
  app.get<{ Params: { id: string } }>('/api/v1/community/circles/:id', async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    try {
      if (!(await isMember(req.params.id, userId))) return reply.status(403).send({ error: 'Join this circle to see its members.' });
      const since = weekStartDhaka();
      const myRating = await ratingOf(userId);
      const [circle, board, peers] = await Promise.all([
        db.query(
          `SELECT id, name, name_bn AS "nameBn", track, level_band AS "levelBand", description,
                  (SELECT COUNT(*)::int FROM public.study_circle_members m WHERE m.circle_id = c.id) AS "memberCount"
             FROM public.study_circles c WHERE id = $1::uuid`,
          [req.params.id],
        ),
        db.query(
          `WITH members AS (SELECT user_id FROM public.study_circle_members WHERE circle_id = $1::uuid),
                practice AS (
                  SELECT pa.user_id, COUNT(*) FILTER (WHERE pa.is_correct)::int AS pts
                    FROM public.practice_attempts pa JOIN members USING (user_id)
                   WHERE pa.created_at >= $2::timestamptz GROUP BY pa.user_id),
                exams AS (
                  SELECT es.user_id, COALESCE(SUM(es.correct_count), 0)::int AS pts
                    FROM public.exam_submissions es JOIN members USING (user_id)
                   WHERE es.submitted_at >= $2::timestamptz GROUP BY es.user_id)
           SELECT m.user_id AS "userId", u.full_name AS "fullName",
                  (COALESCE(p.pts, 0) + COALESCE(e.pts, 0))::int AS points
             FROM members m
             LEFT JOIN practice p USING (user_id)
             LEFT JOIN exams e USING (user_id)
             LEFT JOIN public.users u ON u.id = m.user_id
            ORDER BY points DESC, m.user_id
            LIMIT 200`,
          [req.params.id, since],
        ),
        db.query(
          `SELECT m.user_id AS "userId", u.full_name AS "fullName", COALESCE(br.rating, $3)::int AS rating
             FROM public.study_circle_members m
             LEFT JOIN public.users u ON u.id = m.user_id
             LEFT JOIN public.battle_ratings br ON br.user_id = m.user_id
            WHERE m.circle_id = $1::uuid AND m.user_id <> $2::uuid
              AND ABS(COALESCE(br.rating, $3) - $4) <= $5
              AND (EXISTS (SELECT 1 FROM public.practice_attempts pa WHERE pa.user_id = m.user_id AND pa.created_at >= now() - interval '14 days')
                   OR EXISTS (SELECT 1 FROM public.exam_submissions es WHERE es.user_id = m.user_id AND es.submitted_at >= now() - interval '14 days'))
            ORDER BY ABS(COALESCE(br.rating, $3) - $4), m.joined_at
            LIMIT 8`,
          [req.params.id, userId, DEFAULT_RATING, myRating, PEER_WINDOW],
        ),
      ]);
      const ranked = board.rows.map((r, i) => ({ rank: i + 1, userId: r.userId, name: r.userId === userId ? 'You' : publicName(r.fullName), points: r.points, isMe: r.userId === userId }));
      return reply.send({
        success: true,
        circle: circle.rows[0],
        weekStartsAt: since,
        leaderboard: ranked.slice(0, 20),
        me: ranked.find((r) => r.isMe) ?? null,
        myRating,
        peers: peers.rows.map((p) => ({ userId: p.userId, name: publicName(p.fullName), rating: p.rating, band: levelBand(p.rating) })),
      });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // Challenge a circle-mate to a 1v1 (room created on battle-service by the app).
  app.post('/api/v1/community/challenges', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    const parsed = ChallengeSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid challenge.' });
    const { toUserId, circleId, roomCode } = parsed.data;
    if (toUserId === userId) return reply.status(400).send({ error: 'You can’t challenge yourself.' });
    try {
      const both = await db.query(
        'SELECT COUNT(*)::int AS n FROM public.study_circle_members WHERE circle_id = $1::uuid AND user_id = ANY($2::uuid[])',
        [circleId, [userId, toUserId]],
      );
      if (both.rows[0].n !== 2) return reply.status(403).send({ error: 'You can only challenge people in your circles.' });
      const pending = await db.query(
        `SELECT 1 FROM public.peer_challenges WHERE from_user_id = $1::uuid AND to_user_id = $2::uuid AND status = 'pending' AND expires_at > now()`,
        [userId, toUserId],
      );
      if (pending.rowCount) return reply.status(409).send({ error: 'You already have a challenge waiting with this learner.' });
      const ins = await db.query(
        `INSERT INTO public.peer_challenges (circle_id, from_user_id, to_user_id, room_code, expires_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, now() + make_interval(secs => $5))
         RETURNING id, expires_at AS "expiresAt"`,
        [circleId, userId, toUserId, roomCode, CHALLENGE_WINDOW_SECONDS],
      );
      return reply.status(201).send({ success: true, challenge: ins.rows[0] });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  app.get('/api/v1/community/challenges', async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    try {
      const res = await db.query(
        `SELECT pc.id, pc.status, pc.room_code AS "roomCode", pc.created_at AS "createdAt", pc.expires_at AS "expiresAt",
                c.name AS "circleName", (pc.to_user_id = $1::uuid) AS "incoming",
                CASE WHEN pc.to_user_id = $1::uuid THEN fu.full_name ELSE tu.full_name END AS "otherName"
           FROM public.peer_challenges pc
           JOIN public.study_circles c ON c.id = pc.circle_id
           LEFT JOIN public.users fu ON fu.id = pc.from_user_id
           LEFT JOIN public.users tu ON tu.id = pc.to_user_id
          WHERE (pc.to_user_id = $1::uuid OR pc.from_user_id = $1::uuid)
            AND pc.created_at > now() - interval '2 days'
          ORDER BY pc.created_at DESC LIMIT 30`,
        [userId],
      );
      return reply.send({
        success: true,
        challenges: res.rows.map(({ otherName, ...c }) => ({
          ...c,
          status: c.status === 'pending' && new Date(c.expiresAt) < new Date() ? 'expired' : c.status,
          roomCode: c.incoming && c.status !== 'pending' ? null : c.roomCode,
          otherName: publicName(otherName),
        })),
      });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/community/challenges/:id/respond', async (req, reply) => {
    const userId = await learnerId(req, reply);
    if (!userId) return;
    const parsed = z.object({ accept: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: 'Choose accept or decline.' });
    try {
      const res = await db.query(
        `UPDATE public.peer_challenges SET status = $3, responded_at = now()
          WHERE id = $1::uuid AND to_user_id = $2::uuid AND status = 'pending' AND expires_at > now()
          RETURNING room_code AS "roomCode"`,
        [req.params.id, userId, parsed.data.accept ? 'accepted' : 'declined'],
      );
      if (!res.rows[0]) return reply.status(410).send({ error: 'This challenge has expired.' });
      return reply.send({ success: true, roomCode: parsed.data.accept ? res.rows[0].roomCode : null });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // ---- Staff ----------------------------------------------------------------

  app.get('/api/v1/management/community/circles', { preHandler: requireStaffRole(['moderator', 'super_admin']) }, async (_req, reply) => {
    try {
      const res = await db.query(
        `SELECT c.id, c.slug, c.name, c.name_bn AS "nameBn", c.track, c.level_band AS "levelBand", c.description, c.is_active AS "isActive",
                (SELECT COUNT(*)::int FROM public.study_circle_members m WHERE m.circle_id = c.id) AS "memberCount",
                (SELECT COUNT(*)::int FROM public.peer_challenges pc WHERE pc.circle_id = c.id AND pc.created_at > now() - interval '7 days') AS "challengesThisWeek"
           FROM public.study_circles c ORDER BY c.track, c.level_band`,
      );
      return reply.send({ success: true, circles: res.rows });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  app.post('/api/v1/management/community/circles', { preHandler: requireStaffRole(['moderator', 'super_admin']) }, async (req, reply) => {
    const parsed = CircleSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.errors[0].message });
    const staff = (req as any).staffUser as StaffJwtPayload;
    const c = parsed.data;
    try {
      const res = await db.query(
        `INSERT INTO public.study_circles (slug, name, name_bn, track, level_band, description, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, name_bn = EXCLUDED.name_bn, track = EXCLUDED.track,
           level_band = EXCLUDED.level_band, description = EXCLUDED.description, is_active = EXCLUDED.is_active, updated_at = now()
         RETURNING id`,
        [c.slug, c.name, c.nameBn ?? null, c.track, c.levelBand, c.description, c.isActive],
      );
      await db.query(
        `INSERT INTO public.staff_audit_logs (actor_email, actor_role, action, entity_type, entity_id, metadata)
         VALUES ($1, $2, 'community.circle.upserted', 'study_circle', $3, $4::jsonb)`,
        [staff.email, staff.role, res.rows[0].id, JSON.stringify({ slug: c.slug, isActive: c.isActive })],
      );
      return reply.send({ success: true, id: res.rows[0].id });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });
};
