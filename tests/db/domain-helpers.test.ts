import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  DELIVERY_FEE_PAISE,
  formatPaise,
  HIGH_VALUE_THRESHOLD_PAISE,
  isHighValue,
  parseMoneyToPaise,
} from '../../src/domain/money.ts'
import {
  isRestaurantOrderable,
  isWithinOpenHours,
  istMinutes,
} from '../../src/domain/opening-hours.ts'
import {
  isDishAllowedByDiet,
  isDishAllergenDataVerified,
  isDishEligible,
  isDishSafeByAllergens,
  normalizeCity,
  resolveRestrictions,
  SUPPORTED_ALLERGENS,
  SUPPORTED_DIETS,
} from '../../src/domain/guardrails.ts'
import { canonicalJson, hashSnapshot } from '../../src/domain/snapshot.ts'
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from '../../src/domain/password.ts'
import { loadSimulatorConfig } from '../../src/domain/simulator-service.ts'

describe('money helpers (integer paise)', () => {
  test('parses and formats numeric(10,2) strings without floating-point rounding', () => {
    assert.equal(parseMoneyToPaise('0'), 0)
    assert.equal(parseMoneyToPaise('30.00'), 3000)
    assert.equal(parseMoneyToPaise('343.5'), 34350)
    assert.equal(parseMoneyToPaise('1970.01'), 197001)
    assert.equal(formatPaise(0), '0.00')
    assert.equal(formatPaise(DELIVERY_FEE_PAISE), '30.00')
    assert.equal(formatPaise(197001 + DELIVERY_FEE_PAISE), '2000.01')
    assert.throws(() => parseMoneyToPaise('-1.00'))
    assert.throws(() => parseMoneyToPaise('12.345'))
    assert.throws(() => parseMoneyToPaise(343 as unknown as string))
  })

  test('high-value boundary is strictly above ₹2,000.00 including delivery fee', () => {
    assert.equal(HIGH_VALUE_THRESHOLD_PAISE, 200000)
    assert.equal(isHighValue(199999), false)
    assert.equal(isHighValue(200000), false)
    assert.equal(isHighValue(200001), true)
  })
})

describe('opening hours in Asia/Kolkata', () => {
  const istIso = (hh: number, mm: number) => {
    // IST = UTC + 05:30 -> UTC = IST - 330 minutes
    const base = Date.UTC(2026, 11, 22, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000
    return new Date(base)
  }

  test('handles standard daytime windows [start, end)', () => {
    assert.equal(isWithinOpenHours('10:00-23:00', istIso(9, 59)), false)
    assert.equal(isWithinOpenHours('10:00-23:00', istIso(10, 0)), true)
    assert.equal(isWithinOpenHours('10:00-23:00', istIso(22, 59)), true)
    assert.equal(isWithinOpenHours('10:00-23:00', istIso(23, 0)), false)
  })

  test('handles midnight-spanning windows (18:00-02:00) including exact 00:00 IST', () => {
    assert.equal(istMinutes(istIso(0, 0)), 0)
    assert.equal(isWithinOpenHours('18:00-02:00', istIso(17, 59)), false)
    assert.equal(isWithinOpenHours('18:00-02:00', istIso(18, 0)), true)
    assert.equal(isWithinOpenHours('18:00-02:00', istIso(23, 59)), true)
    assert.equal(isWithinOpenHours('18:00-02:00', istIso(0, 0)), true)
    assert.equal(isWithinOpenHours('18:00-02:00', istIso(1, 59)), true)
    assert.equal(isWithinOpenHours('18:00-02:00', istIso(2, 0)), false)
  })

  test('fails closed for is_open=false, malformed windows, and zero-length windows', () => {
    assert.equal(isRestaurantOrderable({ isOpen: false, openHours: '10:00-23:00' }, istIso(12, 0)), false)
    assert.equal(isWithinOpenHours('10:00-10:00', istIso(10, 0)), false)
    assert.equal(isWithinOpenHours('not-hours', istIso(12, 0)), false)
  })
})

describe('dietary and allergen guardrails', () => {
  test('enforces all 4 diets and Jain/egg defense-in-depth', () => {
    assert.deepEqual(SUPPORTED_DIETS, ['veg', 'eggetarian', 'nonveg', 'jain'])
    assert.equal(isDishAllowedByDiet({ vegType: 'veg', jainFriendly: false, allergens: [] }, 'veg'), true)
    assert.equal(isDishAllowedByDiet({ vegType: 'veg', jainFriendly: false, allergens: ['egg'] }, 'veg'), false)
    assert.equal(isDishAllowedByDiet({ vegType: 'egg', jainFriendly: false, allergens: ['egg'] }, 'veg'), false)
    assert.equal(isDishAllowedByDiet({ vegType: 'nonveg', jainFriendly: false, allergens: [] }, 'veg'), false)

    assert.equal(isDishAllowedByDiet({ vegType: 'veg', jainFriendly: false, allergens: [] }, 'eggetarian'), true)
    assert.equal(isDishAllowedByDiet({ vegType: 'egg', jainFriendly: false, allergens: ['egg'] }, 'eggetarian'), true)
    assert.equal(isDishAllowedByDiet({ vegType: 'nonveg', jainFriendly: false, allergens: [] }, 'eggetarian'), false)

    assert.equal(isDishAllowedByDiet({ vegType: 'nonveg', jainFriendly: false, allergens: [] }, 'nonveg'), true)

    assert.equal(isDishAllowedByDiet({ vegType: 'veg', jainFriendly: true, allergens: [] }, 'jain'), true)
    assert.equal(isDishAllowedByDiet({ vegType: 'veg', jainFriendly: false, allergens: [] }, 'jain'), false)
    assert.equal(isDishAllowedByDiet({ vegType: 'egg', jainFriendly: true, allergens: ['egg'] }, 'jain'), false)
    assert.equal(isDishAllowedByDiet({ vegType: 'nonveg', jainFriendly: true, allergens: [] }, 'jain'), false)
    assert.equal(isDishAllowedByDiet({ vegType: 'veg', jainFriendly: true, allergens: ['egg'] }, 'jain'), false)
  })

  test('fails closed on missing, malformed, or unsupported allergen data', () => {
    assert.equal(SUPPORTED_ALLERGENS.length, 7)
    for (const bad of [null, undefined, 'peanut', [123], ['sesame']]) {
      assert.equal(isDishAllergenDataVerified({ vegType: 'veg', jainFriendly: true, allergens: bad }), false)
      assert.equal(isDishSafeByAllergens({ vegType: 'veg', jainFriendly: true, allergens: bad }, []), false)
      assert.equal(isDishEligible({ vegType: 'veg', jainFriendly: true, allergens: bad }, { diet: 'veg', allergens: [] }), false)
    }
    for (const allergen of SUPPORTED_ALLERGENS) {
      assert.equal(
        isDishSafeByAllergens({ vegType: 'veg', jainFriendly: true, allergens: [allergen] }, [allergen]),
        false,
        allergen,
      )
    }
  })

  test('prevents per-request restriction relaxation and normalizes cities case-insensitively', () => {
    const narrowed = resolveRestrictions(
      { dietaryPreference: 'veg', allergens: ['peanut'] },
      { diet: 'jain', allergens: ['dairy'] },
    )
    assert.deepEqual(narrowed, { diet: 'jain', allergens: ['dairy', 'peanut'] })

    assert.throws(
      () => resolveRestrictions({ dietaryPreference: 'veg', allergens: [] }, { diet: 'nonveg' }),
      /less restrictive/,
    )
    assert.throws(
      () => resolveRestrictions({ dietaryPreference: 'jain', allergens: [] }, { diet: 'veg' }),
      /less restrictive/,
    )
    assert.throws(
      () => resolveRestrictions({ dietaryPreference: 'veg', allergens: null }),
      /missing or invalid/,
    )
    assert.throws(
      () => resolveRestrictions({ dietaryPreference: 'veg', allergens: ['sesame'] }),
      /unsupported allergen/,
    )

    assert.equal(normalizeCity('  bengaluru '), 'Bengaluru')
    assert.equal(normalizeCity('MUMBAI'), 'Mumbai')
    assert.equal(normalizeCity('Atlantis'), null)
  })
})

describe('snapshot canonicalization and hashing', () => {
  test('produces identical hash regardless of object key order', () => {
    const a = { z: 1, a: { d: 4, b: 2 }, u: undefined }
    const b = { a: { b: 2, d: 4 }, z: 1 }
    assert.equal(canonicalJson(a), canonicalJson(b))
    assert.equal(hashSnapshot(a), hashSnapshot(b))
    assert.match(hashSnapshot(a), /^[0-9a-f]{64}$/)
    assert.notEqual(hashSnapshot({ total_paise: 200000 }), hashSnapshot({ total_paise: 200001 }))
  })
})

describe('scrypt password hashing and simulator config', () => {
  test('hashes with unique salt, verifies right/wrong passwords, and rejects malformed hashes', async () => {
    const h1 = await hashPassword('correct-horse-battery-staple')
    const h2 = await hashPassword('correct-horse-battery-staple')
    assert.notEqual(h1, h2)
    assert.equal(await verifyPassword('correct-horse-battery-staple', h1), true)
    assert.equal(await verifyPassword('wrong-password', h1), false)
    assert.equal(await verifyPassword('anything', DUMMY_PASSWORD_HASH), false)
    assert.equal(await verifyPassword('anything', 'scrypt$v=1$N=999999,r=8,p=1,keylen=64$AA$AA'), false)
    assert.equal(await verifyPassword('anything', 'plaintext'), false)
    assert.equal(await verifyPassword('anything', null), false)
  })

  test('simulator config defaults to disabled and fails closed without strong secret or prod opt-in', () => {
    assert.equal(loadSimulatorConfig({}).enabled, false)
    assert.throws(() => loadSimulatorConfig({ SIMULATOR_ENABLED: 'true', SIMULATOR_SECRET: 'short' }), /at least 16/)
    assert.throws(
      () =>
        loadSimulatorConfig({
          NODE_ENV: 'production',
          SIMULATOR_ENABLED: 'true',
          SIMULATOR_SECRET: '0123456789abcdef',
        }),
      /blocked when NODE_ENV=production/,
    )
    const allowed = loadSimulatorConfig({
      NODE_ENV: 'production',
      SIMULATOR_ENABLED: 'true',
      SIMULATOR_ALLOW_IN_PROD: 'true',
      SIMULATOR_SECRET: '0123456789abcdef',
    })
    assert.equal(allowed.enabled, true)
  })
})
