import { describe, expect, it } from 'vitest';
import {
  generateCurrentTotpCode,
  generateTotpSecretBase32,
  verifyTotpCode,
  verifyTotpCodeWithStep,
} from './totp';

describe('totp verification and step tracking', () => {
  it('returns valid=true and matching 30s time step for valid code, and rejects wrong or malformed codes', async () => {
    const secret = generateTotpSecretBase32();
    const fixedNow = 1_700_000_000_000;
    const expectedStep = Math.floor(fixedNow / 1000 / 30);
    const code = await generateCurrentTotpCode(secret, fixedNow);

    const stepResult = await verifyTotpCodeWithStep(secret, code, fixedNow);
    expect(stepResult).toEqual({ valid: true, step: expectedStep });
    expect(await verifyTotpCode(secret, code, fixedNow)).toBe(true);

    const wrongCode = code === '000000' ? '111111' : '000000';
    expect(await verifyTotpCodeWithStep(secret, wrongCode, fixedNow)).toEqual({
      valid: false,
      step: null,
    });
    expect(await verifyTotpCode(secret, wrongCode, fixedNow)).toBe(false);

    expect(await verifyTotpCodeWithStep(secret, '12345', fixedNow)).toEqual({
      valid: false,
      step: null,
    });
    expect(await verifyTotpCodeWithStep(secret, '12ab56', fixedNow)).toEqual({
      valid: false,
      step: null,
    });
  });

  it('accepts +/-1 time step window and returns exact hit step', async () => {
    const secret = generateTotpSecretBase32();
    const fixedNow = 1_700_000_000_000;
    const prevStepNow = fixedNow - 30_000;
    const prevCode = await generateCurrentTotpCode(secret, prevStepNow);

    const res = await verifyTotpCodeWithStep(secret, prevCode, fixedNow);
    expect(res).toEqual({
      valid: true,
      step: Math.floor(prevStepNow / 1000 / 30),
    });
  });
});
