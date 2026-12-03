import { describe, expect, it } from 'vitest';
import { AppError } from './errors';
import { defineStateMachine } from './state-machine';

const sm = defineStateMachine({
  name: 'Example',
  states: ['draft', 'active', 'closed'] as const,
  transitions: { draft: ['active'], active: ['closed', 'draft'] },
});

describe('defineStateMachine', () => {
  it('allows listed transitions', () => {
    expect(sm.canTransition('draft', 'active')).toBe(true);
    expect(sm.canTransition('active', 'closed')).toBe(true);
  });

  it('rejects every unlisted transition, including self-transitions', () => {
    for (const from of sm.states) {
      for (const to of sm.states) {
        const listed = sm.allowedFrom(from).includes(to);
        expect(sm.canTransition(from, to)).toBe(listed);
      }
    }
    expect(sm.canTransition('draft', 'draft')).toBe(false);
  });

  it('throws INVALID_TRANSITION with details', () => {
    try {
      sm.assertTransition('closed', 'active');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('INVALID_TRANSITION');
      expect((err as AppError).httpStatus).toBe(409);
      expect((err as AppError).details).toEqual({
        machine: 'Example',
        from: 'closed',
        to: 'active',
      });
    }
  });

  it('derives terminal states', () => {
    expect([...sm.terminal]).toEqual(['closed']);
  });

  it('rejects definitions that reference unknown states', () => {
    expect(() =>
      defineStateMachine({
        name: 'Bad',
        states: ['a'] as const,
        transitions: { a: ['b' as 'a'] },
      }),
    ).toThrow(/unknown target state/);
  });
});
