/**
 * CustomerPrivacy: carnet d'adresses, téléphones, promotion.
 * Un describe, preuves nommées.
 */

const config = require("../dist/config").default;
const options = require('../config-test');
config.configure(options.payment);

const should = require('should');
const { Customer, CustomerPrivacy, $stripe, unxor } = require('../dist');

describe('customer.privacy', function() {
  this.timeout(20000);

  const created = [];

  after(async function() {
    for (const id of created) {
      try { await $stripe.customers.del(unxor(id)); } catch (err) { /* cleanup */ }
    }
  });

  function sampleAddress(n, phone) {
    return {
      name: 'Addr ' + n,
      note: 'n' + n,
      floor: String(n),
      streetAddress: 'rue ' + n,
      region: 'Genève',
      postalCode: '120' + n,
      phone: phone,
      lat: 46.2 + n / 100,
      lng: 6.1 + n / 100
    };
  }

  it('carnet keeps three addresses, three phones, and a fourth account phone', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.carnet@example.test',
      'Ada',
      'Lovelace',
      '+41790000004',
      '900001'
    );
    created.push(privacy.id);

    await privacy.addressAdd(sampleAddress(1, '+41790000001'));
    await privacy.addressAdd(sampleAddress(2, '+41790000002'));
    await privacy.addressAdd(sampleAddress(3, '+41790000003'));

    const loaded = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    loaded.addresses.should.have.length(3);
    loaded.addresses.map(a => a.phone).should.eql([
      '+41790000001',
      '+41790000002',
      '+41790000003'
    ]);
    loaded.phone.should.equal('+41790000004');
    loaded.fname.should.equal('Ada');
    loaded.lname.should.equal('Lovelace');
    should.not.exist(loaded.methods);
    should.not.exist(loaded.balance);
  });

  it('promote second, remove first, add fourth, change third phone, then fresh reread keeps ids', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.promote@example.test',
      'Grace',
      'Hopper',
      '+41791110004',
      '900002'
    );
    created.push(privacy.id);

    const customer = await Customer.get(privacy.id);
    await customer.updateCredit(12.5);
    const balanceBefore = (await Customer.get(privacy.id)).balance;

    const a1 = await privacy.addressAdd(sampleAddress(1, '+41791110001'));
    const a2 = await privacy.addressAdd(sampleAddress(2, '+41791110002'));
    const a3 = await privacy.addressAdd(sampleAddress(3, '+41791110003'));

    await privacy.addressPromote(a2.id);
    await privacy.addressRemove({ id: a1.id });
    const a4 = await privacy.addressAdd(sampleAddress(4, '+41791110005'));
    await privacy.addressUpdate(Object.assign({}, a3, { phone: '+41791110033' }));

    await privacy.updateBilling({
      line1: 'billing street 9',
      postal_code: '1209',
      city: 'Genève',
      country: 'CH'
    });

    CustomerPrivacy.clearCache(privacy.id);
    Customer.clearCache(privacy.id);

    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    const ids = fresh.addresses.map(a => a.id);
    ids.should.containEql(a2.id);
    ids.should.containEql(a3.id);
    ids.should.containEql(a4.id);
    ids.should.not.containEql(a1.id);

    const primary = fresh.addresses.find(a => a.primary);
    should.exist(primary);
    primary.id.should.equal(a2.id);

    fresh.addresses.find(a => a.id === a3.id).phone.should.equal('+41791110033');
    fresh.addresses.find(a => a.id === a4.id).phone.should.equal('+41791110005');
    fresh.fname.should.equal('Grace');
    fresh.lname.should.equal('Hopper');
    fresh.billing.line1.should.equal('billing street 9');

    const paid = await Customer.get(privacy.id);
    paid.balance.should.equal(balanceBefore);
    paid.addresses.map(a => a.id).should.containEql(a2.id);
  });

  it('billing stays on Stripe and deliveries use only the metadata address book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.billing@example.test',
      'Radia',
      'Perlman',
      '+41793330000',
      '900032'
    );
    created.push(privacy.id);

    should.not.exist(privacy.shipping);
    should.not.exist(privacy.updateShipping);
    should.not.exist(privacy.address);

    await privacy.updateBilling({
      line1: 'billing street 4',
      postal_code: '1204',
      city: 'Genève',
      country: 'CH'
    });
    const delivery = await privacy.addressAdd(sampleAddress(1, '+41793330001'));

    const stripe = await $stripe.customers.retrieve(unxor(privacy.id));
    should.not.exist(stripe.shipping);
    stripe.address.line1.should.equal('billing street 4');

    CustomerPrivacy.clearCache(privacy.id);
    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.billing.line1.should.equal('billing street 4');
    fresh.addresses.map(a => a.id).should.eql([delivery.id]);
    fresh.addresses[0].primary.should.equal(true);
  });

  it('serialized privacy profile hides the Stripe id and raw metadata', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.serialize@example.test',
      'Radia',
      'Perlman',
      '+41790001111',
      '900027'
    );
    created.push(privacy.id);

    const raw = JSON.stringify(privacy);
    raw.should.not.containEql('cus_');
    raw.should.not.containEql('_metadata');
    Object.keys(privacy).should.not.containEql('_id');
    Object.keys(privacy).should.not.containEql('_metadata');
  });
});
