/**
 * CustomerPrivacy batch resolution: on-demand, deduplication, concurrency cap,
 * single-flight coalescing, and per-item resilience.
 */

const config = require('../dist/config').default;
const options = require('../config-test');
config.configure(options.payment);

const should = require('should');
const { CustomerPrivacy, $stripe, xor, unxor } = require('../dist');

describe('customer.privacy.batch', function() {
  this.timeout(25000);

  const created = [];

  after(async function() {
    for (const id of created) {
      try { await $stripe.customers.del(unxor(id)); } catch (err) { /* cleanup */ }
    }
  });

  it('mode cached returns hits and misses with zero Stripe calls', async function() {
    const origRetrieve = $stripe.customers.retrieve;
    let calls = 0;
    $stripe.customers.retrieve = async function() {
      calls += 1;
      return origRetrieve.apply(this, arguments);
    };

    try {
      const privacy = await CustomerPrivacy.create(
        'privacy.batch.cached@example.test',
        'Grace',
        'Hopper',
        '+41795550001',
        '900101'
      );
      created.push(privacy.id);

      const missingId = xor('cus_batch_missing_cached');
      const res = await CustomerPrivacy.getMany([privacy.id, missingId], { mode: 'cached' });

      calls.should.equal(0);
      res.size.should.equal(2);
      res.get(privacy.id).status.should.equal('ok');
      res.get(privacy.id).privacy.email.should.equal('privacy.batch.cached@example.test');
      res.get(missingId).status.should.equal('miss');
      should.not.exist(res.get(missingId).privacy);
    } finally {
      $stripe.customers.retrieve = origRetrieve;
    }
  });

  it('deduplicates repeated and mixed raw/xor ids and enforces concurrency cap', async function() {
    const origRetrieve = $stripe.customers.retrieve;
    const ids = [
      'cus_batch_conc_1',
      'cus_batch_conc_2',
      'cus_batch_conc_3',
      'cus_batch_conc_4',
      'cus_batch_conc_5'
    ];
    ids.forEach(id => CustomerPrivacy.clearCache(id));

    let inFlight = 0;
    let maxInFlight = 0;
    const callsById = new Map();

    $stripe.customers.retrieve = async function(stripeId) {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      callsById.set(stripeId, (callsById.get(stripeId) || 0) + 1);
      await new Promise(resolve => setTimeout(resolve, 25));
      inFlight -= 1;
      return {
        id: stripeId,
        email: `${stripeId}@example.test`,
        phone: '+41795550000',
        metadata: { uid: stripeId, fname: 'Batch', lname: stripeId }
      };
    };

    try {
      const input = [
        xor(ids[0]),
        ids[0],
        xor(ids[0]),
        xor(ids[1]),
        xor(ids[2]),
        xor(ids[3]),
        xor(ids[4])
      ];
      const res = await CustomerPrivacy.getMany(input, { concurrency: 2 });

      maxInFlight.should.be.belowOrEqual(2);
      callsById.size.should.equal(5);
      for (const id of ids) {
        callsById.get(id).should.equal(1);
      }

      res.get(xor(ids[0])).status.should.equal('ok');
      res.get(ids[0]).status.should.equal('ok');
      res.get(xor(ids[0])).privacy.email.should.equal(`${ids[0]}@example.test`);
      res.get(ids[0]).privacy.should.equal(res.get(xor(ids[0])).privacy);
    } finally {
      $stripe.customers.retrieve = origRetrieve;
      ids.forEach(id => CustomerPrivacy.clearCache(id));
    }
  });

  it('coalesces concurrent get() calls on a cache miss into one Stripe request', async function() {
    const origRetrieve = $stripe.customers.retrieve;
    const stripeId = 'cus_batch_singleflight';
    CustomerPrivacy.clearCache(stripeId);

    let calls = 0;
    $stripe.customers.retrieve = async function(id) {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 30));
      return {
        id,
        email: 'singleflight@example.test',
        phone: '',
        metadata: { uid: '900102', fname: 'Single', lname: 'Flight' }
      };
    };

    try {
      const [a, b, c] = await Promise.all([
        CustomerPrivacy.get(xor(stripeId)),
        CustomerPrivacy.get(stripeId),
        CustomerPrivacy.get(xor(stripeId))
      ]);
      calls.should.equal(1);
      a.email.should.equal('singleflight@example.test');
      b.should.equal(a);
      c.should.equal(a);
    } finally {
      $stripe.customers.retrieve = origRetrieve;
      CustomerPrivacy.clearCache(stripeId);
    }
  });

  it('re-checks cache when a queued getMany item starts after being cached meanwhile', async function() {
    const origRetrieve = $stripe.customers.retrieve;
    const idA = 'cus_batch_recheck_a';
    const idB = 'cus_batch_recheck_b';
    CustomerPrivacy.clearCache(idA);
    CustomerPrivacy.clearCache(idB);

    let callsB = 0;
    let releaseA;
    const aBlocked = new Promise(resolve => { releaseA = resolve; });

    $stripe.customers.retrieve = async function(id) {
      if (id === idA) {
        await aBlocked;
        return {
          id: idA,
          email: 'a@example.test',
          phone: '',
          metadata: { uid: '900105', fname: 'A', lname: 'One' }
        };
      }
      callsB += 1;
      return {
        id: idB,
        email: 'b.fresh@example.test',
        phone: '',
        metadata: { uid: '900106', fname: 'B', lname: 'Fresh' }
      };
    };

    try {
      const batchPromise = CustomerPrivacy.getMany([idA, idB], { concurrency: 1 });
      await new Promise(resolve => setTimeout(resolve, 10));

      // While idB is waiting behind idA, a fresh read populates the cache for idB.
      await CustomerPrivacy.get(idB, { mode: 'fresh' });
      callsB.should.equal(1);

      releaseA();
      const res = await batchPromise;
      callsB.should.equal(1);
      res.get(idB).status.should.equal('ok');
      res.get(idB).privacy.email.should.equal('b.fresh@example.test');
    } finally {
      $stripe.customers.retrieve = origRetrieve;
      CustomerPrivacy.clearCache(idA);
      CustomerPrivacy.clearCache(idB);
    }
  });

  it('does not coalesce across clearCache or repopulate cache with a stale in-flight read', async function() {
    const origRetrieve = $stripe.customers.retrieve;
    const stripeId = 'cus_batch_invalidate';
    CustomerPrivacy.clearCache(stripeId);

    let calls = 0;
    let releaseFirst;
    const firstBlocked = new Promise(resolve => { releaseFirst = resolve; });

    $stripe.customers.retrieve = async function(id) {
      calls += 1;
      const attempt = calls;
      if (attempt === 1) {
        await firstBlocked;
        return {
          id,
          email: 'stale@example.test',
          phone: '',
          metadata: { uid: '900107', fname: 'Stale', lname: 'Old' }
        };
      }
      return {
        id,
        email: 'newer@example.test',
        phone: '',
        metadata: { uid: '900107', fname: 'Newer', lname: 'Fresh' }
      };
    };

    try {
      const firstPromise = CustomerPrivacy.get(stripeId);
      await new Promise(resolve => setTimeout(resolve, 10));

      CustomerPrivacy.clearCache(stripeId);

      const second = await CustomerPrivacy.get(stripeId);
      calls.should.equal(2);
      second.email.should.equal('newer@example.test');

      releaseFirst();
      const first = await firstPromise;
      first.email.should.equal('stale@example.test');

      // The stale response must not have overwritten the newer cached profile.
      CustomerPrivacy.cached(stripeId).email.should.equal('newer@example.test');
    } finally {
      $stripe.customers.retrieve = origRetrieve;
      CustomerPrivacy.clearCache(stripeId);
    }
  });

  it('fresh read started during an in-flight load still updates the cache when load finishes first', async function() {
    const origRetrieve = $stripe.customers.retrieve;
    const stripeId = 'cus_batch_fresh_over_load';
    CustomerPrivacy.clearCache(stripeId);

    let calls = 0;
    let releaseLoad;
    let releaseFresh;
    const loadBlocked = new Promise(resolve => { releaseLoad = resolve; });
    const freshBlocked = new Promise(resolve => { releaseFresh = resolve; });

    $stripe.customers.retrieve = async function(id) {
      calls += 1;
      if (calls === 1) {
        await loadBlocked;
        return {
          id,
          email: 'older.load@example.test',
          phone: '',
          metadata: { uid: '900108', fname: 'Older', lname: 'Load' }
        };
      }
      await freshBlocked;
      return {
        id,
        email: 'newer.fresh@example.test',
        phone: '',
        metadata: { uid: '900108', fname: 'Newer', lname: 'Fresh' }
      };
    };

    try {
      const loadPromise = CustomerPrivacy.get(stripeId);
      await new Promise(resolve => setTimeout(resolve, 10));

      const freshPromise = CustomerPrivacy.get(stripeId, { mode: 'fresh' });
      await new Promise(resolve => setTimeout(resolve, 10));

      releaseLoad();
      const loaded = await loadPromise;
      loaded.email.should.equal('older.load@example.test');
      should.not.exist(CustomerPrivacy.cached(stripeId));

      releaseFresh();
      const fresh = await freshPromise;
      fresh.email.should.equal('newer.fresh@example.test');
      CustomerPrivacy.cached(stripeId).email.should.equal('newer.fresh@example.test');
    } finally {
      $stripe.customers.retrieve = origRetrieve;
      CustomerPrivacy.clearCache(stripeId);
    }
  });

  it('isolates deleted and errored customers without failing the batch (live Stripe)', async function() {
    const alive = await CustomerPrivacy.create(
      'privacy.batch.alive@example.test',
      'Ada',
      'Lovelace',
      '+41795550010',
      '900103'
    );
    created.push(alive.id);

    const gone = await CustomerPrivacy.create(
      'privacy.batch.gone@example.test',
      'Charles',
      'Babbage',
      '+41795550011',
      '900104'
    );
    created.push(gone.id);

    await $stripe.customers.del(unxor(gone.id));
    CustomerPrivacy.clearCache(alive.id);
    CustomerPrivacy.clearCache(gone.id);

    const bogusId = xor('cus_does_not_exist_999999');
    const res = await CustomerPrivacy.getMany([alive.id, gone.id, bogusId, alive.id]);

    res.size.should.equal(3);

    const aliveEntry = res.get(alive.id);
    aliveEntry.status.should.equal('ok');
    aliveEntry.privacy.email.should.equal('privacy.batch.alive@example.test');
    should.exist(CustomerPrivacy.cached(alive.id));

    const goneEntry = res.get(gone.id);
    goneEntry.status.should.equal('deleted');
    should.not.exist(goneEntry.privacy);
    should.not.exist(CustomerPrivacy.cached(gone.id));

    const bogusEntry = res.get(bogusId);
    bogusEntry.status.should.equal('error');
    should.exist(bogusEntry.error);
  });
});
