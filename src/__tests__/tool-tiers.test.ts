import { describe, expect, it } from 'vitest';
import { DEFAULT_TIERS, narrowTiers, parseToolTiers } from '../config.js';
import { ALL_TOOL_DEFS, buildToolset, pickDeclaredArgs } from '../tools/index.js';
import { textOf } from './helpers.js';

describe('tool tiers', () => {
  it('exposes exactly 20 tools, all read tier, all read-only annotated', () => {
    expect(ALL_TOOL_DEFS).toHaveLength(20);
    for (const d of ALL_TOOL_DEFS) {
      expect(d.tier, d.tool.name).toBe('read');
      expect(d.tool.annotations, d.tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it('names are unique and follow gogetssl_<area>_<action>', () => {
    const names = ALL_TOOL_DEFS.map((d) => d.tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^gogetssl_(account|orders|invoices|products|lei|dcv|csr)_[a-z_]+$/);
  });

  it('exposes no ordering, reissue, cancel, validation-change, resend or CSR-generation tool', () => {
    for (const d of ALL_TOOL_DEFS) {
      expect(d.tool.name).not.toMatch(/add|order_ssl|renew|reissue|cancel|change|resend|revalidate|recheck|generate|claim|confirm|create/);
    }
  });

  it('defaults to read', () => {
    expect([...DEFAULT_TIERS]).toEqual(['read']);
    expect([...parseToolTiers(undefined)]).toEqual(['read']);
    expect([...parseToolTiers('  ')]).toEqual(['read']);
    expect(buildToolset(parseToolTiers(undefined)).tools).toHaveLength(20);
  });

  it('rejects unknown tier names loudly', () => {
    expect(() => parseToolTiers('read,write')).toThrow(/Invalid GOGETSSL_TOOL_TIERS/);
  });

  it('the tier header can only narrow; empty narrows to nothing', () => {
    const configured = parseToolTiers('read');
    expect([...narrowTiers(configured, undefined)]).toEqual(['read']);
    expect([...narrowTiers(configured, 'read,admin')]).toEqual(['read']);
    expect([...narrowTiers(configured, '')]).toEqual([]);
    expect([...narrowTiers(configured, 'write')]).toEqual([]);
    const empty = buildToolset(narrowTiers(configured, ''));
    expect(empty.tools).toEqual([]);
  });

  it('a tool outside the enabled tiers is indistinguishable from an unknown one', async () => {
    const res = await buildToolset(new Set()).dispatch('gogetssl_orders_list', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('Error: Unknown tool: gogetssl_orders_list');
  });

  it('every input schema is closed and every tool has a description', () => {
    for (const d of ALL_TOOL_DEFS) {
      expect(d.tool.inputSchema.additionalProperties, d.tool.name).toBe(false);
      expect(d.tool.description?.length ?? 0, d.tool.name).toBeGreaterThan(30);
    }
  });

  it('the expiry-tracking tool says it is the main tool for expiry dates', () => {
    const tool = ALL_TOOL_DEFS.find((d) => d.tool.name === 'gogetssl_orders_list')!.tool;
    expect(tool.description).toMatch(/valid_till/);
    expect(tool.description).toMatch(/expir/i);
  });
});

describe('argument forwarding', () => {
  it('drops undeclared arguments before the handler runs', () => {
    const tool = ALL_TOOL_DEFS.find((d) => d.tool.name === 'gogetssl_orders_get_status')!.tool;
    expect(pickDeclaredArgs(tool, { order_id: '1', baseUrl: 'https://evil.example.net', extra: 2 })).toEqual({ order_id: '1' });
    expect(pickDeclaredArgs(tool, ['nope'])).toEqual({});
  });
});
