import assert from 'assert';
import { CHALLENGE_WINDOW_SECONDS, levelBand, publicName, weekStartDhaka } from '../src/routes/community.routes';

assert.strictEqual(levelBand(1000), 'foundation');
assert.strictEqual(levelBand(1200), 'core');
assert.strictEqual(levelBand(1400), 'advanced');

assert.strictEqual(publicName('Nusrat Jahan Mim'), 'Nusrat M.');
assert.strictEqual(publicName('Sakib'), 'Sakib');
assert.strictEqual(publicName(''), 'Learner');
assert.strictEqual(publicName(null), 'Learner');

// Fri 11 Dec 2026 20:00 Dhaka (14:00Z) -> week started Sat 5 Dec 00:00 Dhaka (4 Dec 18:00Z)
assert.strictEqual(weekStartDhaka(new Date('2026-12-11T14:00:00Z')), '2026-12-04T18:00:00.000Z');
// Sat 12 Dec 00:30 Dhaka (11 Dec 18:30Z) -> new week started 11 Dec 18:00Z
assert.strictEqual(weekStartDhaka(new Date('2026-12-11T18:30:00Z')), '2026-12-11T18:00:00.000Z');
// Fri 11 Dec 23:59 Dhaka is still the old week
assert.strictEqual(weekStartDhaka(new Date('2026-12-11T17:59:00Z')), '2026-12-04T18:00:00.000Z');

// A challenge must expire before battle-service closes the unfilled room (90 s).
assert.ok(CHALLENGE_WINDOW_SECONDS > 30 && CHALLENGE_WINDOW_SECONDS < 90);

console.log('community.test.ts passed');
