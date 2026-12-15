import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SqlCall = { text: string; values: unknown[] };

const mock = vi.hoisted(() => {
  const state = {
    calls: [] as SqlCall[],
    existingParameters: undefined as unknown,
  };
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      state.calls.push({ text, values });
      if (text.startsWith('insert into tenants')) {
        const slug = String(values[0]);
        return [
          {
            id: `tenant-${slug}`,
            slug,
            settings: { programTerms: { name: 'Лоя' } },
          },
        ];
      }
      if (text.startsWith('select id') && text.includes('from loyalty_rules')) {
        return state.existingParameters === undefined
          ? []
          : [{ id: 'existing-rule', parameters: state.existingParameters }];
      }
      if (text.startsWith('insert into loyalty_rules')) {
        return [{ id: 'created-rule' }];
      }
      return [];
    },
    {
      json: (value: unknown) => ({ __json: value }),
      end: vi.fn(async () => {}),
    },
  );
  return { state, sql };
});

vi.mock('postgres', () => ({ default: vi.fn(() => mock.sql) }));

async function runSeed(): Promise<void> {
  await import('./seed-loyalty.mjs');
}

describe('seed-loyalty rule parameters', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://unit-test.invalid/loyalty';
    mock.state.calls = [];
    mock.state.existingParameters = undefined;
  });

  afterEach(() => {
    delete process.env.DATABASE_URL;
    vi.resetModules();
  });

  it('writes a new tiered rule as a jsonb object, not a string scalar', async () => {
    await runSeed();

    const inserts = mock.state.calls.filter((call) =>
      call.text.startsWith('insert into loyalty_rules'),
    );
    expect(inserts).toHaveLength(2);
    for (const insert of inserts) {
      expect(insert.values).toContainEqual({
        __json: expect.objectContaining({
          ruleType: 'tiered_cashback',
          basePercent: 3,
          stepMinor: 300_000,
        }),
      });
    }
  });

  it('repairs an active rule previously stored as a jsonb string', async () => {
    mock.state.existingParameters = JSON.stringify({
      ruleType: 'tiered_cashback',
      basePercent: 3,
      stepMinor: 300_000,
      stepPercent: 1,
      tiers: [{ key: 'friend', name: 'Друг', thresholdMinor: 0 }],
    });

    await runSeed();

    const repairs = mock.state.calls.filter((call) =>
      call.text.startsWith('update loyalty_rules set parameters'),
    );
    expect(repairs).toHaveLength(2);
    for (const repair of repairs) {
      expect(repair.values).toContainEqual({
        __json: expect.objectContaining({
          ruleType: 'tiered_cashback',
          stepMinor: 300_000,
        }),
      });
    }
  });
});
