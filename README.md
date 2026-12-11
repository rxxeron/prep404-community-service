# prep404-community-service

The people layer of Prep404, on port **4048** behind the gateway.

| Area | Learner API | Staff API |
|---|---|---|
| **Human mentoring** | `/api/v1/mentor/requests` (ask, follow up, rate) | `/api/v1/management/mentor/requests` (queue, claim, reply, close) |
| **Peer community** | `/api/v1/community/circles` (join up to 3, weekly leaderboard, peers near your level), `/api/v1/community/challenges` (1v1 invites) | `/api/v1/management/community/circles` |

Learners sign in with Supabase; staff use the shared staff JWT (`rbac.middleware.ts`).

**Privacy.** Learners are often minors:
- Contact details are blocked or redacted in mentoring.
- Peers see only a first name plus initial, level band and weekly points.
- There is no learner-to-learner free text.

**Database.** The tables come from the migrations in the root repo:
- `supabase/migrations/20261214_human_mentoring.sql`
- `supabase/migrations/20261215_peer_community.sql`

```bash
cp .env.example .env
npm install
npm run dev     # http://localhost:4048/health
npm test
```
