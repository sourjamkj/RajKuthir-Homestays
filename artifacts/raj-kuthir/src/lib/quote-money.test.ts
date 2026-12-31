import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isFreeStay, isPriced, payButtonLabel } from './quote-money.ts';

test('a free-code quote of ₹0 is priced and can be confirmed', () => {
  const free = { available: true, totalPaise: 0, advancePaise: 0 };
  assert.equal(isPriced(free), true);
  assert.equal(isFreeStay(free), true);
  assert.equal(payButtonLabel(free, '₹0'), 'Confirm your free stay');
});

test('a paid quote asks for the advance', () => {
  const paid = { available: true, totalPaise: 660_000, advancePaise: 462_000 };
  assert.equal(isFreeStay(paid), false);
  assert.equal(payButtonLabel(paid, '₹4,620'), 'Hold dates & pay ₹4,620');
});

test('no price yet, or nights not available, is neither priced nor free', () => {
  for (const quote of [null, { available: true }, { available: false, totalPaise: 0, advancePaise: 0 }]) {
    assert.equal(isPriced(quote), false);
    assert.equal(isFreeStay(quote), false);
  }
});
