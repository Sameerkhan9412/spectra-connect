import { AppError } from './errors';

/**
 * Declarative state machine (LLD §6). Each SRS SM-00x table is defined once with
 * `defineStateMachine` and every status write must pass `assertTransition`.
 * Any transition not listed is rejected.
 */
export interface StateMachine<S extends string> {
  readonly name: string;
  readonly states: readonly S[];
  readonly terminal: ReadonlySet<S>;
  canTransition(from: S, to: S): boolean;
  assertTransition(from: S, to: S): void;
  allowedFrom(from: S): readonly S[];
}

export function defineStateMachine<S extends string>(def: {
  name: string;
  states: readonly S[];
  transitions: Readonly<Partial<Record<S, readonly S[]>>>;
}): StateMachine<S> {
  const known = new Set<S>(def.states);
  const edges = new Map<S, ReadonlySet<S>>();

  for (const [from, targets] of Object.entries(def.transitions) as [S, readonly S[]][]) {
    if (!known.has(from)) {
      throw new Error(`${def.name}: unknown source state "${from}"`);
    }
    for (const to of targets) {
      if (!known.has(to)) {
        throw new Error(`${def.name}: unknown target state "${to}" (from "${from}")`);
      }
    }
    edges.set(from, new Set(targets));
  }

  const terminal = new Set(def.states.filter((s) => (edges.get(s)?.size ?? 0) === 0));

  const canTransition = (from: S, to: S): boolean => edges.get(from)?.has(to) ?? false;

  return {
    name: def.name,
    states: def.states,
    terminal,
    canTransition,
    assertTransition(from, to) {
      if (!canTransition(from, to)) {
        throw new AppError('INVALID_TRANSITION', `${def.name}: ${from} → ${to} is not allowed`, {
          machine: def.name,
          from,
          to,
        });
      }
    },
    allowedFrom(from) {
      return [...(edges.get(from) ?? [])];
    },
  };
}
