import { type MoveName } from '@smogon/calc';
import { PokemonInitialBoosts } from '@showdex/consts/dex/stats';
import { PseudoWeatherMap } from '@showdex/consts/dex/terrain';
import { WeatherMap } from '@showdex/consts/dex/weather';
import { type CalcdexPlayerKey } from '@showdex/interfaces/calc';
import { chunkStepQueueTurns } from '@showdex/utils/battle/chunkStepQueueTurns';
import { formatId } from '@showdex/utils/core/formatId';
import { NoAbility } from './isInferenceFormat';
import { resolveIllusion } from './resolveIllusion';
import {
  type HackmonsDamageEffectiveness,
  type HackmonsInferenceEvent,
  type HackmonsInferenceFieldSnapshot,
  type HackmonsInferencePokemonSnapshot,
  type HackmonsInferenceSideSnapshot,
} from './types';

interface PendingMove {
  turn: number;
  stepIndex: number;
  attackerSlot?: string;
  attackerId: string;
  attackerKey?: CalcdexPlayerKey;
  attackerName: string;
  moveName: MoveName;
  boosts: Showdown.StatsTableNoHp;
  status: Showdown.PokemonStatus | '';
  crit?: boolean;

  /**
   * Whether Quick Claw, Custap Berry or Quick Draw put this move first in its priority bracket, so
   * its place in the turn order says nothing about Speed.
   */
  orderForced?: boolean;

  /**
   * Whether the mover was transformed when it moved: its Speed was its target's, not its own.
   */
  transformed?: boolean;

  /**
   * Everything a speed comparison reads, as of when this mover was picked to act -- which is when its
   * place ahead of the next mover was decided (gen 8+ re-sorts the queue after every action). The
   * end-of-turn state the pairs used to read misses a Trick Room/Tailwind that ended in the residuals
   * (inverting the order) and a Speed boost the next mover only gained from this move (Steam Engine).
   */
  orderContext?: SpeedOrderContext;

  // the turn's history as the sim reads it when this move runs (see turnHistoryPowerDoubled())
  lastTurnFailed?: boolean;
  sideFaintedLastTurn?: boolean;
  statsLoweredThisTurn?: boolean;
  priorSuccessfulMoveId?: string;

  /**
   * Targets whose NEXT hit of this move crit -- Showdown logs `-crit` immediately before that hit's
   * own `-damage` line, so a multi-hit move that crits on only some of its hits is knowable here
   * (and nowhere else).
   */
  pendingCritTargets?: Set<string>;
  multiHit?: boolean;
  hits?: number;
  effectiveness?: HackmonsDamageEffectiveness;
  dynamaxed?: boolean;
  hitCounter?: number;
  moveRepeatCount?: number;
  defenseCurled?: boolean;
  attackerStint?: number;
}

interface PendingDamageEvent {
  turn: number;
  stepIndex: number;
  defenderSwitchedIn?: boolean;
  attackerSlot?: string;
  attackerId: string;
  defenderSlot?: string;
  defenderId: string;
  defenderKey?: CalcdexPlayerKey;
  attackerName: string;
  defenderName: string;
  moveName: MoveName;
  attackerStartHp?: number;
  attackerMaxHp?: number;
  startHp: number;
  endHp: number;
  maxHp: number;
  totalDamage: number;
  hitDamages: number[];
  powerDoubled?: boolean;
  survivalCapped?: boolean;
  critHits: boolean[];
  recoilObserved?: boolean;
  effectiveness?: HackmonsDamageEffectiveness;
  attackerBoosts: Showdown.StatsTableNoHp;
  defenderBoosts: Showdown.StatsTableNoHp;
  attackerStatus: Showdown.PokemonStatus | '';
  defenderStatus: Showdown.PokemonStatus | '';
  field: HackmonsInferenceFieldSnapshot;
  attackerSide: HackmonsInferenceSideSnapshot;
  defenderSide: HackmonsInferenceSideSnapshot;
  attackerFaintCount: number;
  defenderFaintCount: number;
  attackerSnapshot: HackmonsInferencePokemonSnapshot;
  defenderSnapshot: HackmonsInferencePokemonSnapshot;
  rawLine: string;
  defenderStint?: number;
}

// moves whose damage the sim fixes by level, HP or damage taken: getDamage() returns for `damage`,
// `damageCallback` and `ohko` BEFORE modifyDamage(), the only place -supereffective/-resisted are
// emitted. A hit from one carries no spread information, and its missing effectiveness line would
// read as "neutral" -- which, against a resisting defender, looks exactly like a type-change ability.
// Derived from pokemon-showdown's data/moves.ts (+ gen mods); Bide sets `damage` from its condition.
const FormulaBypassingMoveIds = new Set([
  'bide', 'comeuppance', 'counter', 'dragonrage', 'endeavor', 'finalgambit', 'fissure',
  'guardianofalola', 'guillotine', 'horndrill', 'metalburst', 'mirrorcoat', 'naturesmadness',
  'nightshade', 'psywave', 'ruination', 'seismictoss', 'sheercold', 'sonicboom', 'superfang',
]);

// a hit with no -supereffective/-resisted line was neutral -- except Struggle, which is typeless from
// gen 4 on and so never logs one; reading it as neutral would contradict the dex's Normal type
// against Rock/Steel/Ghost and look like a type-change ability
const unmarkedEffectiveness = (
  moveName: string,
): HackmonsDamageEffectiveness => (formatId(moveName) === 'struggle' ? undefined : 'neutral');

interface TurnHistory {
  hitByTarget: boolean;
  targetHurt: boolean;
  targetActed: boolean;
  targetSwitchedIn: boolean;
  targetSwitchingOut: boolean;
  lastTurnFailed: boolean;
  sideFaintedLastTurn: boolean;
  statsLoweredThisTurn: boolean;
  priorSuccessfulMoveId: string;
}

// the sim's basePowerCallback for each move that doubles on something earlier in the turn
const turnHistoryPowerDoubled = (
  moveId: string,
  turn: TurnHistory,
): boolean => {
  switch (moveId) {
    case 'avalanche':
    case 'revenge': return turn.hitByTarget;
    case 'assurance': return turn.targetHurt;
    // doubled unless the target has yet to move (`queue.willMove`) or just switched in
    case 'payback': return turn.targetActed && !turn.targetSwitchedIn;
    case 'boltbeak':
    case 'fishiousrend': return turn.targetSwitchedIn || !turn.targetActed;
    case 'pursuit': return turn.targetSwitchingOut;
    case 'stompingtantrum':
    case 'temperflare': return turn.lastTurnFailed;
    case 'retaliate': return turn.sideFaintedLastTurn;
    case 'lashout': return turn.statsLoweredThisTurn;
    case 'fusionflare': return turn.priorSuccessfulMoveId === 'fusionbolt';
    case 'fusionbolt': return turn.priorSuccessfulMoveId === 'fusionflare';
    default: return undefined;
  }
};

type SpeedOrderParticipant = Pick<PendingMove,
| 'attackerSlot' | 'attackerId' | 'attackerKey' | 'attackerName' | 'attackerStint'
| 'orderForced' | 'transformed'> & Partial<Pick<PendingMove, 'moveName' | 'boosts' | 'status'>> & { residualItem?: string; };

interface SpeedOrderContext {
  trickRoom: boolean;
  tailwind: Set<CalcdexPlayerKey>;
  field: HackmonsInferenceFieldSnapshot;
  boosts: Map<string, Showdown.StatsTableNoHp>;
  status: Map<string, Showdown.PokemonStatus | ''>;
  pokemon: Map<string, HackmonsInferencePokemonSnapshot>;
}

const cloneBoosts = (
  boosts?: Partial<Showdown.StatsTableNoHp>,
): Showdown.StatsTableNoHp => ({
  atk: boosts?.atk || 0,
  def: boosts?.def || 0,
  spa: boosts?.spa || 0,
  spd: boosts?.spd || 0,
  spe: boosts?.spe || 0,
});

const statFromLog = (value: string): Showdown.StatNameNoHp => {
  switch (formatId(value)) {
    case 'atk':
    case 'def':
    case 'spa':
    case 'spd':
    case 'spe':
      return formatId(value) as Showdown.StatNameNoHp;
    case 'spc':
      return 'spa';
    default:
      return null;
  }
};

const getBoosts = (
  boostState: Map<string, Showdown.StatsTableNoHp>,
  pokemonId: string,
): Showdown.StatsTableNoHp => {
  if (!boostState.has(pokemonId)) {
    boostState.set(pokemonId, cloneBoosts(PokemonInitialBoosts));
  }

  return boostState.get(pokemonId);
};

const clearBoosts = (
  boostState: Map<string, Showdown.StatsTableNoHp>,
  pokemonId: string,
): void => {
  boostState.set(pokemonId, cloneBoosts(PokemonInitialBoosts));
};

const getStatus = (
  statusState: Map<string, Showdown.PokemonStatus | ''>,
  pokemonId: string,
): Showdown.PokemonStatus | '' => statusState.get(pokemonId) || '';

const getHp = (
  hpState: Map<string, number>,
  pokemonId: string,
): number => hpState.get(pokemonId);

const getMaxHp = (
  maxHpState: Map<string, number>,
  pokemonId: string,
): number => maxHpState.get(pokemonId);

const cloneFieldSnapshot = (
  field: HackmonsInferenceFieldSnapshot,
): HackmonsInferenceFieldSnapshot => ({
  weather: field.weather || null,
  terrain: field.terrain || null,
  isMagicRoom: !!field.isMagicRoom,
  isWonderRoom: !!field.isWonderRoom,
  isGravity: !!field.isGravity,
  neutralizingGas: field.neutralizingGas || undefined,
});

const clonePokemonSnapshot = (
  snapshot?: HackmonsInferencePokemonSnapshot,
): HackmonsInferencePokemonSnapshot => ({
  types: snapshot?.types?.length ? [...snapshot.types] : null,
  typeChanged: !!snapshot?.typeChanged,
  teraType: snapshot?.teraType || null,
  terastallized: !!snapshot?.terastallized,
  stellarMoves: snapshot?.stellarMoves?.length ? [...snapshot.stellarMoves] : undefined,
  abilityConfirmed: !!snapshot?.abilityConfirmed,
  itemConfirmed: !!snapshot?.itemConfirmed,
  revealedItem: snapshot?.revealedItem || null,
  roosted: !!snapshot?.roosted,
  grounded: !!snapshot?.grounded,
  itemLost: !!snapshot?.itemLost,
  embargoed: !!snapshot?.embargoed,
  unburdenActive: !!snapshot?.unburdenActive,
  speedSource: snapshot?.speedSource,
  consumedItem: snapshot?.consumedItem || undefined,
  itemEpoch: snapshot?.itemEpoch,
  heldItem: snapshot?.heldItem,
  boostedStat: snapshot?.boostedStat || null,
  slowStart: !!snapshot?.slowStart,
  powerTrick: !!snapshot?.powerTrick,
  tarShot: !!snapshot?.tarShot,
  abilityEpoch: snapshot?.abilityEpoch || undefined,
  revealedAbility: snapshot?.revealedAbility || undefined,
  flashFire: !!snapshot?.flashFire,
  charged: snapshot?.charged || undefined,
  teraShell: snapshot?.teraShell || undefined,
  transformedInto: snapshot?.transformedInto || undefined,
});

const getPokemonSnapshot = (
  pokemonState: Map<string, HackmonsInferencePokemonSnapshot>,
  pokemonId: string,
): HackmonsInferencePokemonSnapshot => clonePokemonSnapshot(pokemonState.get(pokemonId));

// side conditions that change what the damage calc produces (screens are a flat multiplier; Tailwind
// feeds the speed-based moves) -- everything else on a side is either hazards (excluded from the
// calc by ShowdexCalcMods) or purely cosmetic here
const ScreenConditions = ['reflect', 'lightscreen', 'auroraveil'];

const effectId = (
  value: string,
): string => formatId((value || '').replace(/^(move|ability|item):\s*/i, ''));

const parseTypeList = (
  value: string,
): Showdown.TypeName[] => (value || '')
  .split('/')
  .map((typeName) => typeName.trim() as Showdown.TypeName)
  .filter(Boolean);

const parsePokemonToken = (token: string): { id: string; slot?: string; playerKey?: CalcdexPlayerKey; name: string; } => {
  const trimmed = token?.trim() || '';
  const [side, ...nameParts] = trimmed.split(':');
  const name = nameParts.join(':').trim() || trimmed;
  const sideId = side?.trim() || trimmed;
  const playerKey = sideId.match(/^p[1-4]/i)?.[0] as CalcdexPlayerKey;

  return {
    id: formatId(`${sideId}:${name || sideId}`),
    slot: formatId(sideId),
    playerKey,
    name,
  };
};

const parseHpToken = (token: string): { hp?: number; maxhp?: number; } => {
  const [value] = (token || '').split(' ');
  const [hp, maxhp] = (value || '').split('/').map((n) => Number(n));

  return {
    hp: Number.isFinite(hp) ? hp : null,
    maxhp: Number.isFinite(maxhp) ? maxhp : null,
  };
};

interface TransformCopy {
  // `slotStint`: the copier's slot's switch-in count then, which moves on if anything is sent into that slot
  copier: { playerKey?: CalcdexPlayerKey; name: string; epoch: number; slot?: string; slotStint: number; };
  target: { id: string; playerKey?: CalcdexPlayerKey; name: string; epoch: number; };
}

interface ChunkMutableState {
  boostState: Map<string, Showdown.StatsTableNoHp>;
  statusState: Map<string, Showdown.PokemonStatus | ''>;
  hpState: Map<string, number>;
  maxHpState: Map<string, number>;
  pokemonState: Map<string, HackmonsInferencePokemonSnapshot>;
  hitCounterState: Map<string, number>;
  moveRepeatState: Map<string, { moveId: string; count: number; }>;
  defenseCurlState: Set<string>;
  dynamaxedState: Set<string>;
  // mons transformed since their last switch-in, to the mon each copied: Transform copies the target's
  // actual non-HP stats (sim transformInto(): storedStats), so the copier's own spread models none of them
  transformedState: Map<string, string>;
  // per copier, its latest Transform: who it copied and the ability epoch each side was in, so a side whose
  // current ability we know (our own team's) can pin the other side's (see withTransformedAbilities())
  transformCopyState: Map<string, TransformCopy>;
  activeStintState: Map<string, number>;
  activeSlotStintState: Map<string, number>;
  trickRoomActive: boolean;
  tailwindState: Set<CalcdexPlayerKey>;
  // damage-relevant side conditions per player (`'reflect'`, `'lightscreen'`, `'auroraveil'`)
  screenState: Map<CalcdexPlayerKey, Set<string>>;
  // running count of Pokemon fainted per player -- Supreme Overlord's "allies fainted"
  faintState: Map<CalcdexPlayerKey, number>;
  fieldState: HackmonsInferenceFieldSnapshot;
  // each mon's move result this turn & last turn, as the sim's moveThisTurnResult/moveLastTurnResult
  // (false = failed: missed, no effect, blocked, or couldn't move; null = had no option, e.g. recharge)
  moveResultState: Map<string, { thisTurn?: boolean | null; lastTurn?: boolean | null; }>;
  // players who had a mon faint this turn / last turn (Retaliate)
  faintedThisTurnState: Set<CalcdexPlayerKey>;
  faintedLastTurnState: Set<CalcdexPlayerKey>;
  // item swaps (Trick, Switcheroo): each mon's current swap count ("epoch") and, per epoch, the item it
  // held then (null: none) -- a swap is where the log names what BOTH mons were holding before it
  itemEpochState: Map<string, number>;
  itemHistoryState: Map<string, (string | null)[]>;
  // per mon, the ability revealed for each ability epoch (see the snapshot's `abilityEpoch`)
  abilityHistoryState: Map<string, string[]>;
  // from the log's `|gen|N`: through gen 7 a turn's order is fixed at its start, gen 8+ re-sorts it
  gen?: number;
  freeForAll?: boolean;
  // `|gametype|singles`: the only shape where a mon KO'd before it acted lets the order be read off
  singles?: boolean;
}

const createParserState = (): ChunkMutableState => ({
  boostState: new Map(),
  statusState: new Map(),
  hpState: new Map(),
  maxHpState: new Map(),
  // times each Pokemon has been directly hit by a damaging move this battle (Rage Fist's power scales
  // off this). Unlike boosts/status, this does NOT reset on switch -- it's a persistent battle stat,
  // matching the real mechanic (and how Last Respects' faintCounter is already treated in this codebase)
  pokemonState: new Map(),
  hitCounterState: new Map(),
  // tracks, per attacker, the move most recently landed & how many consecutive prior turns it landed
  // in a row -- Fury Cutter/Rollout's power doubles off this. Resets on a different move, a miss/immune,
  // or a switch-out (see the `move`/`-miss`/`-immune`/`switch` handlers below)
  moveRepeatState: new Map(),
  // attackers who've used Defense Curl since their last switch-in -- doubles Rollout's power on top of
  // moveRepeatState's own scaling, and (unlike moveRepeatState) never resets on a miss/different move
  defenseCurlState: new Set(),
  dynamaxedState: new Set(),
  transformedState: new Map(),
  transformCopyState: new Map(),
  // per-mon count of how many times it's been sent out (bumped on every switch-in) -- two of a mon's
  // moves sharing a stint but NOT sharing a moveName prove it wasn't Choice-locked during that stint
  activeStintState: new Map(),
  activeSlotStintState: new Map(),
  trickRoomActive: false,
  tailwindState: new Set(),
  screenState: new Map(),
  faintState: new Map(),
  moveResultState: new Map(),
  faintedThisTurnState: new Set(),
  faintedLastTurnState: new Set(),
  itemEpochState: new Map(),
  itemHistoryState: new Map(),
  abilityHistoryState: new Map(),
  fieldState: {
    weather: null,
    terrain: null,
    isMagicRoom: false,
    isWonderRoom: false,
    isGravity: false,
  },
});

// deep enough to isolate a cached snapshot from further mutation -- per-mon boost records are
// mutated in place elsewhere (`boosts[stat] = ...`), so a shallow Map copy would let live processing
// after this point corrupt a snapshot that's supposed to stay frozen for the next incremental resume
const getSideSnapshot = (
  screenState: Map<CalcdexPlayerKey, Set<string>>,
  tailwindState: Set<CalcdexPlayerKey>,
  playerKey?: CalcdexPlayerKey,
): HackmonsInferenceSideSnapshot => {
  const screens = (playerKey && screenState.get(playerKey)) || new Set<string>();

  return {
    isReflect: screens.has('reflect'),
    isLightScreen: screens.has('lightscreen'),
    isAuroraVeil: screens.has('auroraveil'),
    isTailwind: !!playerKey && tailwindState.has(playerKey),
  };
};

const cloneParserState = (
  state: ChunkMutableState,
): ChunkMutableState => ({
  boostState: new Map([...state.boostState].map(([id, boosts]) => [id, cloneBoosts(boosts)])),
  statusState: new Map(state.statusState),
  hpState: new Map(state.hpState),
  maxHpState: new Map(state.maxHpState),
  pokemonState: new Map([...state.pokemonState].map(([id, snapshot]) => [id, clonePokemonSnapshot(snapshot)])),
  hitCounterState: new Map(state.hitCounterState),
  moveRepeatState: new Map([...state.moveRepeatState].map(([id, entry]) => [id, { ...entry }])),
  defenseCurlState: new Set(state.defenseCurlState),
  dynamaxedState: new Set(state.dynamaxedState),
  transformedState: new Map(state.transformedState),
  transformCopyState: new Map([...state.transformCopyState]),
  activeStintState: new Map(state.activeStintState),
  activeSlotStintState: new Map(state.activeSlotStintState),
  trickRoomActive: state.trickRoomActive,
  tailwindState: new Set(state.tailwindState),
  screenState: new Map([...state.screenState].map(([key, screens]) => [key, new Set(screens)])),
  faintState: new Map(state.faintState),
  fieldState: cloneFieldSnapshot(state.fieldState),
  moveResultState: new Map([...state.moveResultState].map(([id, entry]) => [id, { ...entry }])),
  faintedThisTurnState: new Set(state.faintedThisTurnState),
  faintedLastTurnState: new Set(state.faintedLastTurnState),
  itemEpochState: new Map(state.itemEpochState),
  itemHistoryState: new Map([...state.itemHistoryState].map(([id, items]) => [id, [...items]])),
  abilityHistoryState: new Map([...state.abilityHistoryState].map(([id, abilities]) => [id, [...abilities]])),
  gen: state.gen,
  freeForAll: state.freeForAll,
  singles: state.singles,
});

// processes a single turn-chunk against the running (mutable) parser state, returning just that
// chunk's events -- factored out of parseHackmonsInferenceEvents() so the incremental resume path
// below can replay only the chunks that actually need it instead of the whole stepQueue every time
const processChunk = (
  steps: string[],
  turnNumber: number,
  state: ChunkMutableState,
): {
  events: HackmonsInferenceEvent[];
  ignoredEventCount: number;
} => {
  const {
    boostState,
    statusState,
    hpState,
    maxHpState,
    pokemonState,
    hitCounterState,
    moveRepeatState,
    defenseCurlState,
    dynamaxedState,
    transformedState,
    transformCopyState,
    activeStintState,
    activeSlotStintState,
    tailwindState,
    screenState,
    faintState,
    fieldState,
    moveResultState,
    faintedThisTurnState,
    faintedLastTurnState,
    itemEpochState,
    itemHistoryState,
    abilityHistoryState,
  } = state;

  const events: HackmonsInferenceEvent[] = [];
  let ignoredEventCount = 0;

  {
    const pendingMoves = new Map<string, PendingMove>();
    const moveOrder: PendingMove[] = [];
    const pendingDamageEvents = new Map<string, PendingDamageEvent>();
    const orderForcedIds = new Set<string>();
    const instructedIds = new Set<string>();
    // mons Helping Hand powered up this turn (`-singleturn|TARGET|Helping Hand|[of] USER`)
    const helpingHandIds = new Set<string>();

    // this turn's history, for the moves turnHistoryPowerDoubled() covers
    const directHits = new Set<string>(); // `${victimId}|${attackerId}`
    const hurtIds = new Set<string>();
    const actedIds = new Set<string>();
    const switchedInIds = new Set<string>();
    const pursuitTargetIds = new Set<string>();

    // mons whose NEXT move hit is held at 1 HP -- Focus Sash/Sturdy/Endure/Focus Band are logged before
    // the -damage they cap
    const survivalCapIds = new Set<string>();
    const statsLoweredIds = new Set<string>();
    let lastSuccessfulMoveId: string = null;

    // the running mover's result this turn turns false on any sign its move failed
    const markLastMoveFailed = () => {
      const lastMove = [...pendingMoves.values()].at(-1);

      if (lastMove?.attackerId) {
        moveResultState.set(lastMove.attackerId, { ...moveResultState.get(lastMove.attackerId), thisTurn: false });
      }

      lastSuccessfulMoveId = null;
    };

    // an item used up by the hit that follows it: a resist berry (`[weaken]`, defender) or a Gem
    // (`[from] gem`, attacker)
    const consumedForHit = new Map<string, string>();

    // defenders whose next hit Tera Shell forced "not very effective"
    const teraShellIds = new Set<string>();

    // the pair (and their epochs going in) of the Trick/Switcheroo whose item lines follow
    let pendingSwap: { epochs: Map<string, number>; } = null;

    const recordHeldItem = (pokemonId: string, epoch: number, item: string | null) => {
      const history = itemHistoryState.get(pokemonId) || [];

      history[epoch] = item;
      itemHistoryState.set(pokemonId, history);
    };

    // the target of a Future Sight/Doom Desire that just came due: its hit is logged like a move's,
    // but with no `move` line of its own, so it would land on whichever move came last
    let delayedHitTargetId: string = null;

    // this turn's hits with the step they landed on, for the end-of-turn attackerMovedLast pass
    const turnHits: { event: HackmonsInferenceEvent; stepIndex: number; }[] = [];

    const flushPendingDamageEvents = () => {
      pendingDamageEvents.forEach((pendingEvent) => {
        const pendingMove = pendingMoves.get(pendingEvent.attackerId);

        turnHits.push({ event: null, stepIndex: pendingEvent.stepIndex });
        events.push({
          id: `${pendingEvent.turn}:${pendingEvent.stepIndex}:${pendingEvent.attackerId}:${pendingEvent.defenderId}:${formatId(pendingEvent.moveName)}`,
          turn: pendingEvent.turn,
          attackerSlot: pendingEvent.attackerSlot,
          attackerId: pendingEvent.attackerId,
          attackerKey: pendingMove?.attackerKey,
          defenderSlot: pendingEvent.defenderSlot,
          defenderId: pendingEvent.defenderId,
          defenderKey: pendingEvent.defenderKey,
          attackerName: pendingEvent.attackerName,
          defenderName: pendingEvent.defenderName,
          moveName: pendingEvent.moveName,
          damage: pendingEvent.totalDamage,
          attackerStartHp: pendingEvent.attackerStartHp,
          attackerMaxHp: pendingEvent.attackerMaxHp,
          startHp: pendingEvent.startHp,
          endHp: pendingEvent.endHp,
          maxHp: pendingEvent.maxHp,
          crit: pendingEvent.critHits.some(Boolean) || pendingMove?.crit,
          critHits: [...pendingEvent.critHits],
          multiHit: pendingMove?.multiHit,
          hits: pendingMove?.hits,
          effectiveness: pendingEvent.effectiveness || pendingMove?.effectiveness || unmarkedEffectiveness(pendingEvent.moveName),
          attackerDynamaxed: !!pendingMove?.dynamaxed,
          attackerHitCounter: pendingMove?.hitCounter,
          attackerMoveRepeatCount: pendingMove?.moveRepeatCount,
          attackerDefenseCurled: pendingMove?.defenseCurled,
          attackerStint: pendingMove?.attackerStint,
          defenderStint: pendingEvent.defenderStint,
          powerDoubled: pendingEvent.powerDoubled,
          defenderSwitchedIn: pendingEvent.defenderSwitchedIn || undefined,
          survivalCapped: pendingEvent.survivalCapped || undefined,
          hitDamages: [...pendingEvent.hitDamages],
          recoilObserved: !!pendingEvent.recoilObserved,
          attackerBoosts: cloneBoosts(pendingEvent.attackerBoosts),
          defenderBoosts: cloneBoosts(pendingEvent.defenderBoosts),
          attackerStatus: pendingEvent.attackerStatus,
          defenderStatus: pendingEvent.defenderStatus,
          field: cloneFieldSnapshot(pendingEvent.field),
          attackerSide: { ...pendingEvent.attackerSide },
          defenderSide: { ...pendingEvent.defenderSide },
          attackerFaintCount: pendingEvent.attackerFaintCount,
          defenderFaintCount: pendingEvent.defenderFaintCount,
          attackerSnapshot: clonePokemonSnapshot(pendingEvent.attackerSnapshot),
          defenderSnapshot: clonePokemonSnapshot(pendingEvent.defenderSnapshot),
          rawLine: pendingEvent.rawLine,
        });
        turnHits[turnHits.length - 1].event = events[events.length - 1];
      });

      pendingDamageEvents.clear();
    };

    const captureSpeedOrder = (): SpeedOrderContext => ({
      trickRoom: state.trickRoomActive,
      tailwind: new Set(tailwindState),
      field: cloneFieldSnapshot(fieldState),
      boosts: new Map([...boostState].map(([id, boosts]) => [id, cloneBoosts(boosts)])),
      status: new Map(statusState),
      pokemon: new Map([...pokemonState.keys()].map((id) => [id, {
        ...getPokemonSnapshot(pokemonState, id),
        itemEpoch: itemEpochState.get(id),
      }])),
    });

    const recordSpeedOrder = (
      first: SpeedOrderParticipant,
      second: SpeedOrderParticipant,
      context: SpeedOrderContext,
      residualEffect?: string,
    ) => {
      if (first.attackerId === second.attackerId) return;

      const trickRoom = !!context?.trickRoom;
      // Every consumer reads the attacker as the faster participant, including under Trick Room.
      const [faster, slower] = trickRoom ? [second, first] : [first, second];
      const boostsOf = (mon: SpeedOrderParticipant) => (
        !residualEffect && mon === first ? mon.boosts : context?.boosts.get(mon.attackerId)
      );
      const statusOf = (mon: SpeedOrderParticipant) => (
        !residualEffect && mon === first ? mon.status : context?.status.get(mon.attackerId) ?? mon.status
      );
      const snapshotOf = (mon: SpeedOrderParticipant) => ({
        ...clonePokemonSnapshot(context?.pokemon.get(mon.attackerId)),
        ...(mon.residualItem ? { itemConfirmed: true, revealedItem: mon.residualItem, heldItem: mon.residualItem } : null),
      });
      const fasterSnapshot = snapshotOf(faster);
      const slowerSnapshot = snapshotOf(slower);
      const reciprocalSwap = fasterSnapshot.speedSource === slower.attackerId
        && slowerSnapshot.speedSource === faster.attackerId;
      const source = residualEffect ? `residual:${formatId(residualEffect)}`
        : `${formatId(faster.moveName)}:${formatId(slower.moveName)}`;

      events.push({
        eventType: 'speed',
        id: `${turnNumber}:speed:${faster.attackerId}:${slower.attackerId}:${source}`,
        turn: turnNumber,
        attackerSlot: faster.attackerSlot,
        attackerId: faster.attackerId,
        attackerKey: faster.attackerKey,
        defenderSlot: slower.attackerSlot,
        defenderId: slower.attackerId,
        defenderKey: slower.attackerKey,
        attackerName: faster.attackerName,
        defenderName: slower.attackerName,
        moveName: faster.moveName,
        slowerMoveName: slower.moveName,
        residualEffect,
        attackerStint: faster.attackerStint,
        defenderStint: slower.attackerStint,
        speedOrderSuppressed: !context
          || !!faster.orderForced || !!slower.orderForced
          || !!faster.transformed || !!slower.transformed
          || (!!(fasterSnapshot.speedSource || slowerSnapshot.speedSource) && !reciprocalSwap),
        trickRoom: trickRoom || undefined,
        attackerBoosts: cloneBoosts(boostsOf(faster)),
        defenderBoosts: cloneBoosts(boostsOf(slower)),
        attackerStatus: statusOf(faster),
        defenderStatus: statusOf(slower),
        attackerSide: { isTailwind: !!faster.attackerKey && !!context?.tailwind.has(faster.attackerKey) },
        defenderSide: { isTailwind: !!slower.attackerKey && !!context?.tailwind.has(slower.attackerKey) },
        field: cloneFieldSnapshot(context?.field || fieldState),
        attackerSnapshot: fasterSnapshot,
        defenderSnapshot: slowerSnapshot,
        rawLine: residualEffect ? `|speed|${faster.attackerName}|${residualEffect}|${slower.attackerName}`
          : `|speed|${faster.attackerName}|${faster.moveName}|${slower.attackerName}|${slower.moveName}`,
      });
    };

    // a mon KO'd by a move before it could act, with the move that did it: the KO means the attacker went first
    const preemptedOrders: [PendingMove, SpeedOrderParticipant][] = [];

    const flushSpeedOrderEvents = () => {
      const activeMoves = moveOrder.filter((move) => !!move.attackerId && !!move.moveName);

      preemptedOrders.forEach(([first, second]) => recordSpeedOrder(first, second, first.orderContext));

      for (let i = 0; i < activeMoves.length - 1; i++) {
        const first = activeMoves[i];
        // Gen 8+ re-sorts after each action. Earlier generations fix move order at turn start.
        const context = state.gen && state.gen <= 7 ? activeMoves[0].orderContext : first.orderContext;

        recordSpeedOrder(first, activeMoves[i + 1], context);
      }
    };

    let residualContext: SpeedOrderContext;
    let residualWeather: string;
    const residualOrders = new Map<string, SpeedOrderParticipant[]>();

    const observeResidualOrder = (type: string, token: string, from: string): boolean => {
      if (!residualContext || !from) return false;

      const effect = effectId(from);
      const item = /^item:\s*(Leftovers|Black Sludge)$/i.exec(from)?.[1];
      let group: string;

      // Distinct residual phases can fire in a fixed order regardless of the participants' Speed.
      if (type === '-damage' && effect === residualWeather) {
        group = effect === 'sandstorm' ? 'Sandstorm' : 'Hail';
      } else if (state.gen >= 4) {
        if (item && (type === '-heal' || (type === '-damage' && effect === 'blacksludge'))) {
          group = 'Leftovers / Black Sludge';
        } else if (type === '-heal' && effect === 'grassyterrain') {
          group = 'Grassy Terrain';
        } else if (type === '-damage' && (effect === 'psn' || effect === 'tox')) {
          group = 'poison';
        } else if (type === '-damage' && effect === 'brn') {
          group = 'burn';
        }
      }

      if (!group) return false;

      const mon = parsePokemonToken(token);
      const earlier = residualOrders.get(group) || [];

      if (!mon.slot) return false;
      if (earlier.some((entry) => entry.attackerId === mon.id)) return true;

      const participant: SpeedOrderParticipant = {
        attackerId: mon.id,
        attackerKey: mon.playerKey,
        attackerName: mon.name,
        attackerSlot: mon.slot,
        attackerStint: activeSlotStintState.get(mon.slot) || activeStintState.get(mon.id) || 0,
        transformed: !!residualContext.pokemon.get(mon.id)?.transformedInto,
        residualItem: item,
      };

      earlier.forEach((entry) => {
        if (entry.attackerKey !== mon.playerKey) recordSpeedOrder(entry, participant, residualContext, group);
      });
      earlier.push(participant);
      residualOrders.set(group, earlier);

      return true;
    };

    // a Stellar Pokemon's damaging move uses up its type's boost for the Pokemon's later moves, never this one
    const markStellarUse = (pokemonId: string, moveName: string) => {
      const snapshot = pokemonState.get(pokemonId);

      if (snapshot?.terastallized && snapshot.teraType === 'Stellar' && !snapshot.stellarMoves?.includes(moveName)) {
        pokemonState.set(pokemonId, {
          ...clonePokemonSnapshot(snapshot),
          stellarMoves: [...(snapshot.stellarMoves || []), moveName],
        });
      }
    };

    // an ability revealed for the mon's current epoch, or (change) a new epoch starting with it
    const recordAbility = (pokemonId: string, name: string, change?: boolean) => {
      if (!pokemonId || !name) {
        return;
      }

      const snapshot = clonePokemonSnapshot(pokemonState.get(pokemonId));
      const history = abilityHistoryState.get(pokemonId) || [];
      const epoch = change ? Math.max(1, history.length) : snapshot.abilityEpoch || 0;

      history[epoch] = name;
      abilityHistoryState.set(pokemonId, history);
      pokemonState.set(pokemonId, {
        ...snapshot,
        abilityConfirmed: true,
        abilityEpoch: epoch || undefined,
        unburdenActive: !change && snapshot.unburdenActive,
      });
    };

    steps.forEach((step, stepIndex) => {
      const parts = step.split('|');
      const type = parts[1];
      const fromTag = parts.find((part) => part.startsWith('[from]'))?.replace(/^\[from\]\s*/, '') || '';
      const ofToken = parts.find((part) => part.startsWith('[of]'))?.replace(/^\[of\]\s*/, '') || '';
      const fromAbility = /^ability:\s*(.+)$/i.exec(fromTag)?.[1] || '';

      // The simulator emits a bare separator before selecting residual effects and calculating their order.
      // A separator before the timestamp begins a new batch of actions instead.
      if (step === '|') {
        residualContext = turnNumber && !steps[stepIndex + 1]?.startsWith('|t:|') ? captureSpeedOrder() : null;
        residualWeather = null;
        residualOrders.clear();
        return;
      }

      if (['t:', 'move', 'switch', 'drag', 'upkeep', 'turn'].includes(type)) residualContext = null;

      if (type === 'gen') {
        state.gen = Number(parts[2]) || undefined;

        return;
      }

      if (type === 'gametype') {
        state.freeForAll = parts[2] === 'freeforall';
        state.singles = parts[2] === 'singles';

        return;
      }

      // abilities: `-ability` with a [from] is a CHANGE (Trace, Receiver, Role Play, Worry Seed, ...),
      // without one a reveal; elsewhere a [from] ability tag reveals its owner's -- the [of] mon where the
      // sim names one on these lines, else the line's own (`-heal` & Pickpocket/Magician `-item` name the
      // other mon as [of], so they're left out)
      if (type === '-ability' && effectId(parts[3]) === 'neutralizinggas' && !fromTag) {
        fieldState.neutralizingGas = parsePokemonToken(parts[2]).id || undefined;
      }

      if (type === '-end' && effectId(parts[3]) === 'neutralizinggas' && parsePokemonToken(parts[2]).id === fieldState.neutralizingGas) {
        fieldState.neutralizingGas = undefined;
      }

      if (type === '-ability') {
        if (fromTag) {
          // Trace/Receiver/Power of Alchemy name the changer's own previous ability; Trace & Role Play
          // reveal the [of] mon's
          if (fromAbility && formatId(fromAbility) !== formatId(parts[3])) {
            recordAbility(parsePokemonToken(parts[2]).id, fromAbility);
          }

          if (ofToken && /^(ability:\s*trace|move:\s*role play|move:\s*doodle)$/i.test(fromTag)) {
            recordAbility(parsePokemonToken(ofToken).id, parts[3]);
          }

          recordAbility(parsePokemonToken(parts[2]).id, parts[3], true);
        } else {
          recordAbility(parsePokemonToken(parts[2]).id, parts[3]);
        }
      } else if (type === '-endability') {
        recordAbility(parsePokemonToken(parts[2]).id, parts[3]);
        recordAbility(parsePokemonToken(parts[2]).id, NoAbility, true);
      } else if (type === '-activate' && /^move:\s*skill swap$/i.test(parts[3] || '')) {
        // `-activate|SOURCE|move: Skill Swap|TARGET'S|SOURCE'S|[of] TARGET` (both blank between allies)
        const source = parsePokemonToken(parts[2]).id;
        const target = parsePokemonToken(ofToken).id;

        if (parts[4] && parts[5]) {
          recordAbility(source, parts[5]);
          recordAbility(target, parts[4]);
          recordAbility(source, parts[4], true);
          recordAbility(target, parts[5], true);
        }
      } else if (fromAbility && (
        ['-weather', '-fieldstart', '-immune', '-damage', '-status', '-boost', '-unboost', '-start'].includes(type)
          || (type === '-item' && formatId(fromAbility) === 'frisk')
      )) {
        recordAbility(parsePokemonToken(ofToken || parts[2]).id, fromAbility);
      }

      if (type === 'move') {
        flushPendingDamageEvents();

        const attacker = parsePokemonToken(parts[2]);
        const moveName = parts[3] as MoveName;

        if (!attacker.id || !moveName) {
          ignoredEventCount++;
          return;
        }

        const moveId = formatId(moveName);
        const repeatEntry = moveRepeatState.get(attacker.id);
        const from = parts.find((part) => part.startsWith('[from]'))?.replace(/^\[from\]\s*/, '');

        // a move the sim ran outside this mon's own slot in the turn order -- Dancer, Magic Bounce,
        // Magic Coat, or one called by Metronome/Sleep Talk/... (`[from] lockedmove` is the mon's own
        // Outrage-style turn). Instruct strips its own `[from]`, so its -singleturn is the tell.
        const outOfOrder = (!!from && effectId(from) !== 'lockedmove') || instructedIds.delete(attacker.id);

        delayedHitTargetId = null;

        if (moveId === 'defensecurl') {
          defenseCurlState.add(attacker.id);
        }

        // re-inserted rather than updated in place, so a mon's second move this turn (a Dancer copy)
        // is the LAST entry -- the -damage/-crit/effectiveness handlers attribute to the last entry
        pendingMoves.delete(attacker.id);
        pendingMoves.set(attacker.id, {
          turn: turnNumber,
          stepIndex,
          attackerSlot: attacker.slot,
          attackerId: attacker.id,
          attackerKey: attacker.playerKey,
          attackerName: attacker.name,
          moveName,
          dynamaxed: dynamaxedState.has(attacker.id),
          boosts: cloneBoosts(getBoosts(boostState, attacker.id)),
          status: getStatus(statusState, attacker.id),
          hitCounter: hitCounterState.get(attacker.id) || 0,
          moveRepeatCount: repeatEntry?.moveId === moveId ? repeatEntry.count : 0,
          defenseCurled: defenseCurlState.has(attacker.id),
          attackerStint: (attacker.slot ? activeSlotStintState.get(attacker.slot) : null) || activeStintState.get(attacker.id) || 0,
          orderForced: orderForcedIds.has(attacker.id),
          transformed: transformedState.has(attacker.id),
          orderContext: outOfOrder ? undefined : captureSpeedOrder(),
          lastTurnFailed: moveResultState.get(attacker.id)?.lastTurn === false,
          sideFaintedLastTurn: !!attacker.playerKey && faintedLastTurnState.has(attacker.playerKey),
          statsLoweredThisTurn: statsLoweredIds.has(attacker.id),
          priorSuccessfulMoveId: lastSuccessfulMoveId,
        });

        moveResultState.set(attacker.id, { ...moveResultState.get(attacker.id), thisTurn: true });
        lastSuccessfulMoveId = moveId;
        if (!outOfOrder) {
          moveOrder.push(pendingMoves.get(attacker.id));
          actedIds.add(attacker.id);
        }

        return;
      }

      if (type === '-block' && effectId(parts[3]) === 'abilityshield') {
        const { id } = parsePokemonToken(parts[2]);

        if (id) {
          pokemonState.set(id, {
            ...getPokemonSnapshot(pokemonState, id),
            itemConfirmed: true,
            revealedItem: 'abilityshield',
          });
        }

        return;
      }

      if (type === 'replace') {
        // The Illusion just ended. It is the same active Pokémon, with its existing HP and stages.
        flushPendingDamageEvents();
        return;
      }

      if (type === '-end' && effectId(parts[3]) === 'illusion') {
        recordAbility(parsePokemonToken(parts[2]).id, 'Illusion');
        return;
      }

      if (type === 'switch' || type === 'drag') {
        flushPendingDamageEvents();

        const pokemon = parsePokemonToken(parts[2]);
        const hp = parseHpToken(parts[4]);

        if (pokemon.id) {
          switchedInIds.add(pokemon.id);

          clearBoosts(boostState, pokemon.id);
          // status persists across switches; the switch line's condition (`246/357 brn`) carries it
          const status = formatId((parts[4] || '').split(' ')[1] || '') as Showdown.PokemonStatus | '';

          if (status) {
            statusState.set(pokemon.id, status);
          } else {
            statusState.delete(pokemon.id);
          }
          moveRepeatState.delete(pokemon.id);
          // the sim's clearVolatile() on switch-in resets both move results
          moveResultState.delete(pokemon.id);
          defenseCurlState.delete(pokemon.id);
          dynamaxedState.delete(pokemon.id);
          transformedState.delete(pokemon.id);
          activeStintState.set(pokemon.id, (activeStintState.get(pokemon.id) || 0) + 1);
          if (pokemon.slot) {
            activeSlotStintState.set(pokemon.slot, (activeSlotStintState.get(pokemon.slot) || 0) + 1);
          }
          const snapshot = pokemonState.get(pokemon.id);

          if (snapshot) {
            pokemonState.set(pokemon.id, {
              teraType: snapshot.teraType || null,
              terastallized: !!snapshot.terastallized,
              typeChanged: false,
              // once revealed, the ability/item stay known even after switching out (unlike types,
              // which do revert to base on switch)
              // an ability changed since (Skill Swap, ...) reverts on switching out: only the one it entered
              // with is still known
              abilityConfirmed: !!abilityHistoryState.get(pokemon.id)?.[0] || (!!snapshot.abilityConfirmed && !snapshot.abilityEpoch),
              itemConfirmed: !!snapshot.itemConfirmed,
              revealedItem: snapshot.revealedItem || null,
              itemLost: !!snapshot.itemLost,
            });
          }

          if (typeof hp.hp === 'number') {
            hpState.set(pokemon.id, hp.hp);
          } else {
            hpState.delete(pokemon.id);
          }
          if (typeof hp.maxhp === 'number') {
            maxHpState.set(pokemon.id, hp.maxhp);
          } else {
            maxHpState.delete(pokemon.id);
          }
        }

        return;
      }

      if (type === '-weather') {
        const effect = effectId(parts[2]);
        const weather = WeatherMap[effect];

        residualWeather = parts.includes('[upkeep]') && ['sandstorm', 'hail'].includes(effect) ? effect : null;
        fieldState.weather = weather || null;
        return;
      }

      if (type === '-fieldstart' || type === '-fieldend') {
        const condition = effectId(parts[2]);
        const active = type === '-fieldstart';
        const terrain = PseudoWeatherMap[condition];

        if (terrain) {
          fieldState.terrain = active ? terrain : null;
          return;
        }

        if (condition === 'magicroom') {
          fieldState.isMagicRoom = active;
          return;
        }

        if (condition === 'wonderroom') {
          fieldState.isWonderRoom = active;
          return;
        }

        if (condition === 'gravity') {
          fieldState.isGravity = active;
          return;
        }

        if (condition === 'trickroom') {
          state.trickRoomActive = active;
          return;
        }
      }

      if (type === '-swapsideconditions') {
        // Court Change moves the conditions with their remaining durations and emits no side starts.
        const sides: CalcdexPlayerKey[] = state.freeForAll ? ['p1', 'p4', 'p2', 'p3'] : ['p1', 'p2'];
        const tailwind = sides.map((side) => tailwindState.has(side));
        const screens = sides.map((side) => screenState.get(side));

        sides.forEach((side, index) => {
          const previous = (index + sides.length - 1) % sides.length;

          if (tailwind[previous]) {
            tailwindState.add(side);
          } else {
            tailwindState.delete(side);
          }

          screenState.set(side, screens[previous] || new Set());
        });

        return;
      }

      if (type === '-sidestart' || type === '-sideend') {
        const side = parsePokemonToken(parts[2]);
        const condition = effectId(parts[3]);

        if (side.playerKey && condition === 'tailwind') {
          if (type === '-sidestart') {
            tailwindState.add(side.playerKey);
          } else {
            tailwindState.delete(side.playerKey);
          }
        }

        if (side.playerKey && ScreenConditions.includes(condition)) {
          const screens = screenState.get(side.playerKey) || new Set<string>();

          if (type === '-sidestart') {
            screens.add(condition);
          } else {
            screens.delete(condition);
          }

          screenState.set(side.playerKey, screens);
        }

        return;
      }

      if (type === 'faint') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.playerKey) {
          faintState.set(pokemon.playerKey, (faintState.get(pokemon.playerKey) || 0) + 1);
          faintedThisTurnState.add(pokemon.playerKey);
        }

        // A mon KO'd by a hit before acting still had an order: its action never ran, so the log has no
        // line to pair with the attacker's -- but had it been slower-or-tied, it would have moved first.
        // Only readable when nothing but Speed could have kept it from moving: singles, and the victim neither
        // switched, nor acted (a `cant` counts), nor can sleep/freeze have stopped it. Its chosen move is unknown,
        // so a negative-priority choice is a leftover the speed likelihood's contamination term covers;
        // Pursuit hits a mon that is leaving, ahead of it whatever the Speeds.
        const attackerEntry = moveOrder.filter((move) => !!move.attackerId && !!move.moveName && move.attackerKey !== pokemon.playerKey).at(-1);
        const victimStatus = statusState.get(pokemon.id);

        if (
          state.singles && !state.freeForAll && turnNumber && !residualContext
          && pokemon.id && attackerEntry?.orderContext
          && formatId(attackerEntry.moveName) !== 'pursuit'
          && !actedIds.has(pokemon.id) && !switchedInIds.has(pokemon.id)
          && !moveOrder.some((move) => move.attackerKey === pokemon.playerKey)
          && victimStatus !== 'slp' && victimStatus !== 'frz'
          && [...pendingDamageEvents.values()].some((e) => e.defenderId === pokemon.id && e.attackerId === attackerEntry.attackerId)
        ) {
          preemptedOrders.push([attackerEntry, {
            attackerId: pokemon.id,
            attackerKey: pokemon.playerKey,
            attackerName: pokemon.name,
            attackerSlot: pokemon.slot,
            attackerStint: (pokemon.slot ? activeSlotStintState.get(pokemon.slot) : null) || activeStintState.get(pokemon.id) || 0,
            transformed: !!attackerEntry.orderContext.pokemon.get(pokemon.id)?.transformedInto,
          }]);
        }

        return;
      }

      if (type === '-terastallize' || type === 'terastallize') {
        const pokemon = parsePokemonToken(parts[2]);
        const teraType = parts[3] as Showdown.TypeName;

        if (pokemon.id && teraType) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            teraType,
            terastallized: true,
          });
        }

        return;
      }

      // `-transform|COPIER|TARGET`: the copier takes the target's stats, boosts, types & ability, so its
      // ability starts a new (unrevealed) epoch
      if (type === '-transform') {
        const pokemon = parsePokemonToken(parts[2]);
        const target = parsePokemonToken(parts[3]);

        if (pokemon.id) {
          transformedState.set(pokemon.id, target.id);

          const history = abilityHistoryState.get(pokemon.id) || [];
          const epoch = Math.max(1, history.length);

          history[epoch] = undefined;
          abilityHistoryState.set(pokemon.id, history);

          const targetSnapshot = pokemonState.get(target.id);

          transformCopyState.set(pokemon.id, {
            copier: {
              playerKey: pokemon.playerKey,
              name: pokemon.name,
              epoch,
              slot: pokemon.slot,
              slotStint: activeSlotStintState.get(pokemon.slot) || 0,
            },
            target: {
              id: target.id,
              playerKey: target.playerKey,
              name: target.name,
              epoch: targetSnapshot?.abilityEpoch || 0,
            },
          });

          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            types: targetSnapshot?.typeChanged && targetSnapshot.types?.length ? [...targetSnapshot.types] : null,
            typeChanged: !!targetSnapshot?.typeChanged,
            abilityConfirmed: false,
            abilityEpoch: epoch,
            revealedAbility: undefined,
            transformedInto: target.id || undefined,
          });

          if (target.id) {
            boostState.set(pokemon.id, cloneBoosts(getBoosts(boostState, target.id)));
          }
        }

        return;
      }

      if (type === '-singleturn' && effectId(parts[3]) === 'helpinghand') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          helpingHandIds.add(pokemon.id);
        }

        return;
      }

      if (type === '-singleturn' && effectId(parts[3]) === 'instruct') {
        const target = parsePokemonToken(parts[2]);

        if (target.id) {
          instructedIds.add(target.id);
        }

        return;
      }

      // `-activate|X|ability: Y` & `-start|X|ability: Y` name X's own ability -- as much a reveal as
      // `-ability`, and the only one Tera Shell, Protosynthesis/Quark Drive or Slow Start ever give
      if ((type === '-activate' || type === '-start') && /^ability:/i.test(parts[3] || '')) {
        const pokemon = parsePokemonToken(parts[2]);
        const ability = effectId(parts[3]);

        if (pokemon.id) {
          recordAbility(pokemon.id, (parts[3] || '').replace(/^ability:\s*/i, ''));
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            abilityConfirmed: true,
            ...(ability === 'slowstart' ? { slowStart: true } : null),
            ...(ability === 'flashfire' && type === '-start' ? { flashFire: true } : null),
          });

          if (ability === 'terashell') {
            teraShellIds.add(pokemon.id);
          }
        }
      }

      if (type === '-start' || type === '-end') {
        const volatile = ({
          powertrick: 'powerTrick',
          tarshot: 'tarShot',
          embargo: 'embargoed',
          charge: 'charged',
        } as const)[effectId(parts[3])];
        const pokemon = parsePokemonToken(parts[2]);

        if (volatile && pokemon.id) {
          pokemonState.set(pokemon.id, { ...clonePokemonSnapshot(pokemonState.get(pokemon.id)), [volatile]: type === '-start' });
        }

        if (volatile) {
          return;
        }
      }

      // Protosynthesis/Quark Drive log the stat they boost as `-start|X|quarkdrivespa`
      const boosterStart = type === '-start' ? /^(?:protosynthesis|quarkdrive)(atk|def|spa|spd|spe)$/.exec(effectId(parts[3])) : null;

      if (boosterStart || (type === '-end' && ['protosynthesis', 'quarkdrive', 'slowstart'].includes(effectId(parts[3])))) {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            ...(boosterStart
              ? { boostedStat: boosterStart[1] as Showdown.StatNameNoHp }
              : effectId(parts[3]) === 'slowstart' ? { slowStart: false } : { boostedStat: null }),
          });
        }

        return;
      }

      if (type === 'cant') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          actedIds.add(pokemon.id);
          // BeforeMove returning false (sleep, paralysis, flinch, no PP, ...) counts as a failed move;
          // recharging returns null -- the mon had no option, which Stomping Tantrum doesn't count
          moveResultState.set(pokemon.id, {
            ...moveResultState.get(pokemon.id),
            thisTurn: effectId(parts[3]) === 'recharge' ? null : false,
          });
        }

        return;
      }

      if (type === '-fail' || (type === '-activate' && ['protect', 'maxguard'].includes(effectId(parts[3])))) {
        markLastMoveFailed();
      }

      if (type === '-activate' && ['endure', 'focusband'].includes(effectId(parts[3]))) {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          survivalCapIds.add(pokemon.id);
        }

        return;
      }

      if (type === '-activate' && effectId(parts[3]) === 'pursuit') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          pursuitTargetIds.add(pokemon.id);
        }

        return;
      }

      if (type === '-activate' && effectId(parts[3]) === 'speedswap') {
        const source = parsePokemonToken(parts[2]).id;
        const target = parsePokemonToken(ofToken).id;

        if (source && target) {
          const sourceSnapshot = getPokemonSnapshot(pokemonState, source);
          const targetSnapshot = getPokemonSnapshot(pokemonState, target);
          const sourceStat = sourceSnapshot.speedSource || source;
          const targetStat = targetSnapshot.speedSource || target;

          pokemonState.set(source, { ...sourceSnapshot, speedSource: targetStat === source ? undefined : targetStat });
          pokemonState.set(target, { ...targetSnapshot, speedSource: sourceStat === target ? undefined : sourceStat });
        }

        return;
      }

      if (type === '-activate' && ['quickclaw', 'custapberry', 'quickdraw'].includes(effectId(parts[3]))) {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          orderForcedIds.add(pokemon.id);
        }

        return;
      }

      if (type === '-end' && ['futuresight', 'doomdesire'].includes(effectId(parts[3]))) {
        delayedHitTargetId = parsePokemonToken(parts[2]).id || null;

        return;
      }

      if (type === '-start' && ['smackdown', 'ingrain'].includes(effectId(parts[3]))) {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            grounded: true,
          });
        }

        return;
      }

      // Roost drops the user's Flying type until the end of the turn
      if (type === '-singleturn' && effectId(parts[3]) === 'roost') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            roosted: true,
          });
        }

        return;
      }

      if (type === 'upkeep' || type === 'turn') {
        pokemonState.forEach((snapshot, pokemonId) => {
          if (snapshot.roosted) {
            pokemonState.set(pokemonId, { ...clonePokemonSnapshot(snapshot), roosted: false });
          }
        });

        // the sim's nextTurn(): this turn's move results & faints become last turn's
        if (type === 'turn') {
          moveResultState.forEach((entry) => {
            entry.lastTurn = entry.thisTurn;
            entry.thisTurn = undefined;
          });

          faintedLastTurnState.clear();
          faintedThisTurnState.forEach((playerKey) => faintedLastTurnState.add(playerKey));
          faintedThisTurnState.clear();
        }

        return;
      }

      if (type === '-start' && effectId(parts[3]) === 'typechange') {
        const pokemon = parsePokemonToken(parts[2]);
        const changedTypes = parseTypeList(parts[4]);

        if (pokemon.id && changedTypes.length) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            types: changedTypes,
            typeChanged: true,
          });
        }

        return;
      }

      if ((type === '-start' || type === '-end') && effectId(parts[3]) === 'dynamax') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          if (type === '-start') {
            dynamaxedState.add(pokemon.id);
          } else {
            dynamaxedState.delete(pokemon.id);
          }
        }

        return;
      }

      if (type === '-start' && effectId(parts[3]) === 'typeadd') {
        const pokemon = parsePokemonToken(parts[2]);
        const addedType = parts[4] as Showdown.TypeName;

        if (pokemon.id && addedType) {
          const snapshot = clonePokemonSnapshot(pokemonState.get(pokemon.id));

          pokemonState.set(pokemon.id, {
            ...snapshot,
            types: [...(snapshot.types || []), addedType],
            typeChanged: true,
          });
        }

        return;
      }

      if (type === '-end' && ['typechange', 'typeadd'].includes(effectId(parts[3]))) {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            types: null,
            typeChanged: false,
          });
        }

        return;
      }

      if (type === '-ability') {
        const pokemon = parsePokemonToken(parts[2]);

        if (effectId(parts[3]) === 'sturdy' && pokemon.id) {
          survivalCapIds.add(pokemon.id);
        }

        return;
      }

      // direct item reveals (Group 6 ground truth) -- `-item` (e.g. Frisk/Trick exposing it) and
      // `-enditem` (consumption/Knock Off) both confirm what the mon WAS holding. Applied forward-only
      // (events already parsed aren't retroactively updated, unlike abilities); a
      // revealed-then-consumed item incorrectly still reads as held for later events -- known,
      // documented limitation (spec §2 "item consumption timelines")
      if (type === '-activate' && ['trick', 'switcheroo'].includes(effectId(parts[3]))) {
        const source = parsePokemonToken(parts[2]);
        const target = parsePokemonToken(parts.find((part) => part.startsWith('[of]'))?.replace(/^\[of\]\s*/, ''));

        pendingSwap = source.id && target.id ? {
          epochs: new Map([source.id, target.id].map((id) => [id, itemEpochState.get(id) || 0])),
        } : null;

        return;
      }

      if (type === '-item' || type === '-enditem') {
        const pokemon = parsePokemonToken(parts[2]);
        const item = effectId(parts[3]);
        const swapped = !!pendingSwap?.epochs.has(pokemon.id)
          && parts.some((part) => /^\[from\] move: (?:Trick|Switcheroo)$/i.test(part));

        // `-item|M|I` = M received I, so the OTHER mon held I going in; `-enditem|M|I` = M gave I away
        // for nothing. Either way M moves to its next epoch holding whatever it now has
        if (swapped) {
          const epoch = pendingSwap.epochs.get(pokemon.id);

          if (type === '-item') {
            pendingSwap.epochs.forEach((otherEpoch, otherId) => {
              if (otherId !== pokemon.id) {
                recordHeldItem(otherId, otherEpoch, parts[3]);
              }
            });
          } else {
            recordHeldItem(pokemon.id, epoch, parts[3]);
          }

          itemEpochState.set(pokemon.id, epoch + 1);
          recordHeldItem(pokemon.id, epoch + 1, type === '-item' ? parts[3] : null);
        }

        if (type === '-enditem' && item === 'focussash' && pokemon.id) {
          survivalCapIds.add(pokemon.id);
        }

        if (type === '-enditem' && pokemon.id && parts.some((part) => ['[weaken]', '[from] gem'].includes(part))) {
          consumedForHit.set(pokemon.id, parts[3]);
        }

        if (pokemon.id && item) {
          pokemonState.set(pokemon.id, {
            ...clonePokemonSnapshot(pokemonState.get(pokemon.id)),
            itemConfirmed: true,
            revealedItem: item,
            // `-item` is a reveal or a newly gained item (Trick, Pickup, Harvest), `-enditem` a loss
            itemLost: type === '-enditem',
            unburdenActive: type === '-enditem',
          });
        }

        return;
      }

      if (type === '-status') {
        const pokemon = parsePokemonToken(parts[2]);
        const status = formatId(parts[3] || '') as Showdown.PokemonStatus | '';

        if (pokemon.id) {
          statusState.set(pokemon.id, status);
        }

        return;
      }

      if (type === '-curestatus' || type === 'curestatus') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          statusState.delete(pokemon.id);
        }

        return;
      }

      if (type === '-boost' || type === '-unboost' || type === '-setboost') {
        const pokemon = parsePokemonToken(parts[2]);
        const stat = statFromLog(parts[3]);
        const amount = Number(parts[4]);

        if (!pokemon.id || !stat || !Number.isFinite(amount)) {
          ignoredEventCount++;
          return;
        }

        const boosts = getBoosts(boostState, pokemon.id);

        if (type === '-unboost') {
          statsLoweredIds.add(pokemon.id);
        }

        if (type === '-setboost') {
          boosts[stat] = Math.max(-6, Math.min(6, amount));
        } else {
          const delta = type === '-unboost' ? -amount : amount;
          boosts[stat] = Math.max(-6, Math.min(6, (boosts[stat] || 0) + delta));
        }

        return;
      }

      if (type === '-clearboost') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          clearBoosts(boostState, pokemon.id);
        }

        return;
      }

      if (type === '-clearallboost') {
        boostState.forEach((_, pokemonId) => clearBoosts(boostState, pokemonId));
        return;
      }

      if (type === '-invertboost' || type === '-clearpositiveboost' || type === '-clearnegativeboost') {
        const pokemon = parsePokemonToken(parts[2]);

        if (pokemon.id) {
          const boosts = getBoosts(boostState, pokemon.id);

          Object.entries(boosts).forEach(([stat, amount]) => {
            const key = stat as Showdown.StatNameNoHp;

            boosts[key] = type === '-invertboost'
              ? -amount || 0
              : type === '-clearpositiveboost' ? Math.min(0, amount) : Math.max(0, amount);
          });
        }

        return;
      }

      if (type === '-swapboost' || type === '-copyboost') {
        const source = parsePokemonToken(parts[2]);
        const target = parsePokemonToken(parts[3]);
        const sourceBoosts = cloneBoosts(getBoosts(boostState, source.id));
        const targetBoosts = cloneBoosts(getBoosts(boostState, target.id));
        // Heart Swap and Psych Up omit the stat list; Power Swap and Guard Swap comma-separate it.
        const stats = parts[4] && !parts[4].startsWith('[')
          ? parts[4].split(',').map(statFromLog).filter(Boolean)
          : Object.keys(sourceBoosts) as Showdown.StatNameNoHp[];

        if (!source.id || !target.id || !stats.length) {
          ignoredEventCount++;
          return;
        }

        stats.forEach((stat) => {
          [sourceBoosts[stat], targetBoosts[stat]] = [targetBoosts[stat], sourceBoosts[stat]];
        });

        boostState.set(source.id, sourceBoosts);

        if (type === '-swapboost') {
          boostState.set(target.id, targetBoosts);
        }

        return;
      }

      if (['-crit', '-supereffective', '-resisted'].includes(type) && delayedHitTargetId
        && parsePokemonToken(parts[2]).id === delayedHitTargetId) {
        return;
      }

      if (type === '-crit') {
        const target = parsePokemonToken(parts[2]);
        const lastMove = [...pendingMoves.values()].at(-1);

        if (target.id && lastMove) {
          lastMove.crit = true;

          if (!lastMove.pendingCritTargets) {
            lastMove.pendingCritTargets = new Set();
          }

          lastMove.pendingCritTargets.add(target.id);
        }

        return;
      }

      if (type === '-hitcount') {
        const target = parsePokemonToken(parts[2]);
        const hits = Number(parts[3]);
        const lastMove = [...pendingMoves.values()].at(-1);

        if (target.id && lastMove && Number.isFinite(hits)) {
          lastMove.multiHit = true;
          lastMove.hits = hits;
        }

        return;
      }

      if (['-supereffective', '-resisted', '-immune'].includes(type)) {
        const effectiveness = ({
          '-supereffective': 'super',
          '-resisted': 'resisted',
          '-immune': 'immune',
        } as Record<string, HackmonsDamageEffectiveness>)[type];
        const lastMove = [...pendingMoves.values()].at(-1);

        if (lastMove?.attackerId) {
          lastMove.effectiveness = effectiveness;

          const pendingEvent = [...pendingDamageEvents.values()]
            .reverse()
            .find((event) => event.attackerId === lastMove.attackerId);

          if (pendingEvent) {
            pendingEvent.effectiveness = effectiveness;
          }
        }

        if (type !== '-immune') {
          return;
        }
      }

      if (type === '-miss' || type === '-immune') {
        // the move never landed, so whatever repeat-power streak (Fury Cutter/Rollout) it might've
        // continued is broken -- the next use of any move starts that attacker fresh at count 0
        const lastMove = [...pendingMoves.values()].at(-1);

        if (lastMove?.attackerId) {
          moveRepeatState.delete(lastMove.attackerId);
        }

        markLastMoveFailed();
        ignoredEventCount++;
        return;
      }

      if (!['-damage', '-heal'].includes(type)) {
        return;
      }

      const observedResidual = observeResidualOrder(type, parts[2], fromTag);

      if (type === '-heal') {
        const pokemon = parsePokemonToken(parts[2]);
        const hp = parseHpToken(parts[3]);

        if (pokemon.id && typeof hp.hp === 'number') {
          hpState.set(pokemon.id, hp.hp);
          if (typeof hp.maxhp === 'number') {
            maxHpState.set(pokemon.id, hp.maxhp);
          }
        } else {
          ignoredEventCount++;
        }

        return;
      }

      if (type !== '-damage') {
        ignoredEventCount++;
        return;
      }

      const defender = parsePokemonToken(parts[2]);
      const hp = parseHpToken(parts[3]);
      const from = parts.find((part) => part.startsWith('[from]'));
      const defenderWasHurt = hurtIds.has(defender.id);

      hurtIds.add(defender.id);

      if (from) {
        // Indirect damage still sets the starting HP for the next direct hit.
        if (defender.id && typeof hp.hp === 'number') {
          hpState.set(defender.id, hp.hp);
          if (typeof hp.maxhp === 'number') {
            maxHpState.set(defender.id, hp.maxhp);
          }
        }

        if (observedResidual) return;

        // a `[from] item: X` line where the damaged mon IS the currently pending move's own attacker
        // is a self-inflicted item effect (Life Orb recoil being the common case) -- both a general
        // item reveal (Group 6) AND, specifically for Life Orb, the corroborating "recoil observed"
        // signal the adoption guard checks for. Other `[from] item:` shapes (e.g. Rocky Helmet, whose
        // item belongs to the OTHER mon) aren't attributed here -- out of scope for this pass.
        const fromItem = /^\[from\] item:/i.test(from) ? effectId(from) : null;
        const recoilPendingMove = [...pendingMoves.values()].at(-1);

        if (fromItem && defender.id && recoilPendingMove?.attackerId === defender.id) {
          pokemonState.set(defender.id, {
            ...clonePokemonSnapshot(pokemonState.get(defender.id)),
            itemConfirmed: true,
            revealedItem: fromItem,
          });

          const recoilDamageKey = [...pendingDamageEvents.keys()]
            .reverse()
            .find((key) => key.startsWith(`${defender.id}:`));

          if (recoilDamageKey) {
            pendingDamageEvents.get(recoilDamageKey).recoilObserved = true;
          }
        }

        ignoredEventCount++;
        return;
      }

      if (defender.id && defender.id === delayedHitTargetId) {
        delayedHitTargetId = null;

        if (typeof hp.hp === 'number') {
          hpState.set(defender.id, hp.hp);
        }

        ignoredEventCount++;
        return;
      }

      const pendingMove = [...pendingMoves.values()].at(-1);
      const attackerStartHp = pendingMove ? getHp(hpState, pendingMove.attackerId) : null;
      const attackerMaxHp = pendingMove ? getMaxHp(maxHpState, pendingMove.attackerId) : null;

      // a KO reads `|-damage|p2a: Mew|0 fnt` -- a bare condition with no `/maxhp` -- so parseHpToken()
      // yields maxhp null & the killing blow (often the single largest, most informative damage event)
      // would be silently dropped by the guard below. Fall back to the defender's tracked max HP from
      // its earlier switch-in/damage lines so the KO hit registers like any other direct hit
      const maxHp = hp.maxhp ?? getMaxHp(maxHpState, defender.id);
      const startHp = getHp(hpState, defender.id) ?? maxHp;
      const damage = typeof startHp === 'number' && typeof hp.hp === 'number'
        ? startHp - hp.hp
        : null;

      if (!pendingMove || !defender.id || typeof damage !== 'number' || damage <= 0 || !maxHp) {
        ignoredEventCount++;
        return;
      }

      // Some moves (notably Shed Tail) pay a fixed HP cost on the user with a bare `-damage` line.
      // Inference events describe damage dealt to another Pokemon; keep the HP state current without
      // treating the user's cost as stat-dependent move damage.
      if (pendingMove.attackerId === defender.id) {
        hpState.set(defender.id, hp.hp);
        maxHpState.set(defender.id, maxHp);
        return;
      }

      // count this hit toward the defender's Rage Fist counter -- each individual hit of a multi-hit
      // move increments it once, since each hit gets its own `-damage` line
      hitCounterState.set(defender.id, (hitCounterState.get(defender.id) || 0) + 1);

      // the move landed, so extend the attacker's repeat-power streak by one for its *next* use --
      // `pendingMove.moveRepeatCount` is the count already baked into *this* event (read at the `move`
      // handler, before this hit was known to land)
      moveRepeatState.set(pendingMove.attackerId, {
        moveId: formatId(pendingMove.moveName),
        count: (pendingMove.moveRepeatCount || 0) + 1,
      });

      // a transformed side's stats were its target's (and its own HP): modelled only between the copier and
      // the mon it copied, whose spread then sets both sides' stats -- any other hit needs a third spread
      const attackerCopied = transformedState.get(pendingMove.attackerId);
      const defenderCopied = transformedState.get(defender.id);
      const copyPair = attackerCopied
        ? attackerCopied === defender.id && !defenderCopied
        : defenderCopied === pendingMove.attackerId;
      const moveId = formatId(pendingMove.moveName);
      const attackerSpeedSource = pokemonState.get(pendingMove.attackerId)?.speedSource;
      const defenderSpeedSource = pokemonState.get(defender.id)?.speedSource;
      const swappedSpeed = attackerSpeedSource || defenderSpeedSource;
      const speedFromOutsidePair = (
        (attackerSpeedSource && attackerSpeedSource !== defender.id)
          || (defenderSpeedSource && defenderSpeedSource !== pendingMove.attackerId)
      );

      if (
        FormulaBypassingMoveIds.has(moveId)
          || ((attackerCopied || defenderCopied) && !copyPair)
          // Only the two participants' raw stats are available when fitting the hit.
          || (swappedSpeed && (copyPair || speedFromOutsidePair) && ['electroball', 'gyroball'].includes(moveId))
      ) {
        markStellarUse(pendingMove.attackerId, pendingMove.moveName);
        hpState.set(defender.id, hp.hp);
        maxHpState.set(defender.id, maxHp);
        ignoredEventCount++;
        return;
      }

      const damageKey = [
        pendingMove.attackerId,
        defender.id,
        formatId(pendingMove.moveName),
      ].join(':');
      const pendingDamage = pendingDamageEvents.get(damageKey);

      // Set.delete() reports whether the `-crit` line that precedes this hit's `-damage` was for
      // this defender, and consumes it so the NEXT hit starts uncrit again
      const hitCrit = !!pendingMove.pendingCritTargets?.delete(defender.id);
      const survivalCapped = survivalCapIds.delete(defender.id)
        || (['falseswipe', 'holdback'].includes(formatId(pendingMove.moveName)) && hp.hp === 1);

      if (pendingDamage) {
        pendingDamage.endHp = hp.hp;
        pendingDamage.maxHp = maxHp;
        pendingDamage.totalDamage += damage;
        pendingDamage.hitDamages.push(damage);
        pendingDamage.critHits.push(hitCrit);
        pendingDamage.survivalCapped = pendingDamage.survivalCapped || survivalCapped;
      } else {
        pendingDamageEvents.set(damageKey, {
          turn: turnNumber,
          stepIndex,
          attackerSlot: pendingMove.attackerSlot,
          attackerId: pendingMove.attackerId,
          defenderSlot: defender.slot,
          defenderId: defender.id,
          defenderKey: defender.playerKey,
          attackerName: pendingMove.attackerName,
          hitDamages: [damage],
          critHits: [hitCrit],
          defenderName: defender.name,
          moveName: pendingMove.moveName,
          attackerStartHp,
          attackerMaxHp,
          startHp,
          endHp: hp.hp,
          maxHp,
          totalDamage: damage,
          effectiveness: pendingMove.effectiveness || unmarkedEffectiveness(pendingMove.moveName),
          attackerBoosts: cloneBoosts(getBoosts(boostState, pendingMove.attackerId)),
          defenderBoosts: cloneBoosts(getBoosts(boostState, defender.id)),
          attackerStatus: getStatus(statusState, pendingMove.attackerId),
          defenderStatus: getStatus(statusState, defender.id),
          field: cloneFieldSnapshot(fieldState),
          attackerSide: {
            ...getSideSnapshot(screenState, tailwindState, pendingMove.attackerKey),
            isHelpingHand: helpingHandIds.has(pendingMove.attackerId) || undefined,
          },
          defenderSide: getSideSnapshot(screenState, tailwindState, defender.playerKey),
          attackerFaintCount: faintState.get(pendingMove.attackerKey) || 0,
          defenderFaintCount: faintState.get(defender.playerKey) || 0,
          attackerSnapshot: {
            ...getPokemonSnapshot(pokemonState, pendingMove.attackerId),
            consumedItem: consumedForHit.get(pendingMove.attackerId),
            itemEpoch: itemEpochState.get(pendingMove.attackerId),
          },
          defenderSnapshot: {
            ...getPokemonSnapshot(pokemonState, defender.id),
            consumedItem: consumedForHit.get(defender.id),
            teraShell: teraShellIds.delete(defender.id) || undefined,
            itemEpoch: itemEpochState.get(defender.id),
          },
          rawLine: step,
          defenderStint: (defender.slot ? activeSlotStintState.get(defender.slot) : null) || activeStintState.get(defender.id) || 0,
          survivalCapped,
          defenderSwitchedIn: switchedInIds.has(defender.id),
          powerDoubled: turnHistoryPowerDoubled(formatId(pendingMove.moveName), {
            hitByTarget: directHits.has(`${pendingMove.attackerId}|${defender.id}`),
            targetHurt: defenderWasHurt,
            targetActed: actedIds.has(defender.id),
            targetSwitchedIn: switchedInIds.has(defender.id),
            targetSwitchingOut: pursuitTargetIds.has(defender.id),
            lastTurnFailed: !!pendingMove.lastTurnFailed,
            sideFaintedLastTurn: !!pendingMove.sideFaintedLastTurn,
            statsLoweredThisTurn: !!pendingMove.statsLoweredThisTurn,
            priorSuccessfulMoveId: pendingMove.priorSuccessfulMoveId,
          }),
        });
      }

      markStellarUse(pendingMove.attackerId, pendingMove.moveName);
      consumedForHit.delete(pendingMove.attackerId);
      consumedForHit.delete(defender.id);
      directHits.add(`${defender.id}|${pendingMove.attackerId}`);
      hpState.set(defender.id, hp.hp);
      maxHpState.set(defender.id, maxHp);
    });

    flushPendingDamageEvents();
    flushSpeedOrderEvents();

    // Analytic: nobody else moved after this hit's attacker for the rest of the turn
    turnHits.forEach(({ event, stepIndex }) => {
      event.attackerMovedLast = !moveOrder.some((move) => (
        move.attackerId !== event.attackerId && move.stepIndex > stepIndex
      ));
    });
  }

  return {
    events,
    ignoredEventCount,
  };
};

interface ParserCacheEntry {
  cachedStepQueue: string[];
  closedChunkCount: number;
  closedEvents: HackmonsInferenceEvent[];
  closedIgnoredCount: number;
  state: ChunkMutableState;
}

// keyed per battleId, so an unrelated battle's saved walk never gets resumed against this one
const ParserStateCache = new Map<string, ParserCacheEntry>();

const isStepQueuePrefix = (
  prefix: string[],
  full: string[],
): boolean => {
  if (full.length < prefix.length) {
    return false;
  }

  for (let i = 0; i < prefix.length; i++) {
    if (full[i] !== prefix[i]) {
      return false;
    }
  }

  return true;
};

// a swap reveals what a mon held BEFORE it, after its earlier events were already emitted (and cached):
// resolve each event's item epoch against the whole history here, instead of in the cached events
const resolveSwappedItems = (
  events: HackmonsInferenceEvent[],
  history: Map<string, (string | null)[]>,
): HackmonsInferenceEvent[] => {
  if (!history.size) {
    return events;
  }

  const resolve = (
    pokemonId: string,
    snapshot: HackmonsInferencePokemonSnapshot,
  ): HackmonsInferencePokemonSnapshot => {
    const item = history.get(pokemonId)?.[snapshot?.itemEpoch || 0];

    return item === undefined ? snapshot : { ...snapshot, heldItem: item };
  };

  return events.map((event) => (
    history.has(event.attackerId) || history.has(event.defenderId)
      ? {
        ...event,
        attackerSnapshot: resolve(event.attackerId, event.attackerSnapshot),
        defenderSnapshot: resolve(event.defenderId, event.defenderSnapshot),
      }
      : event
  ));
};

// abilities don't change on their own: an event before its epoch's reveal had that ability all the same
const resolveRevealedAbilities = (
  events: HackmonsInferenceEvent[],
  history: Map<string, string[]>,
): HackmonsInferenceEvent[] => {
  if (!history.size) {
    return events;
  }

  const resolve = (
    pokemonId: string,
    snapshot: HackmonsInferencePokemonSnapshot,
  ): HackmonsInferencePokemonSnapshot => {
    const ability = snapshot ? history.get(pokemonId)?.[snapshot.abilityEpoch || 0] : undefined;

    return ability ? { ...snapshot, abilityConfirmed: true, revealedAbility: ability } : snapshot;
  };

  return events.map((event) => (
    history.has(event.attackerId) || history.has(event.defenderId)
      ? {
        ...event,
        attackerSnapshot: resolve(event.attackerId, event.attackerSnapshot),
        defenderSnapshot: resolve(event.defenderId, event.defenderSnapshot),
      }
      : event
  ));
};

type KnownTeamMember = Pick<Showdown.ServerPokemon, 'details'> & Partial<Pick<Showdown.ServerPokemon, 'ident' | 'ability'>>;

// Transform gives the copier the target's ability, so for a Transform where one side is on OUR team the
// request tells us the other side's ability: our current ability is the shared one, provided it hasn't
// changed since (same ability epoch on our side) and the copier is still transformed
const withTransformedAbilities = (
  state: ChunkMutableState,
  knownTeam: KnownTeamMember[],
): Map<string, string[]> => {
  const history = new Map([...state.abilityHistoryState].map(([id, abilities]) => [id, [...abilities]]));
  const names = new Map(knownTeam
    .filter((mon) => !!mon?.ident && !!mon.ability)
    .map((mon) => [formatId(mon.ident), mon.ability] as const));

  const pin = (pokemonId: string, epoch: number, ability: string) => {
    const abilities = history.get(pokemonId) || [];

    if (!abilities[epoch]) {
      abilities[epoch] = ability;
      history.set(pokemonId, abilities);
    }
  };

  state.transformCopyState.forEach(({ copier, target }, copierId) => {
    if (state.transformedState.get(copierId) !== target.id) {
      return;
    }

    const copierKnown = names.get(formatId(`${copier.playerKey}:${copier.name}`));
    const targetKnown = names.get(formatId(`${target.playerKey}:${target.name}`));

    // benched, our copier would report its own ability again, not the copied one
    const copierStillOut = (state.activeSlotStintState.get(copier.slot) || 0) === copier.slotStint;

    if (copierKnown && copierStillOut && (state.pokemonState.get(copierId)?.abilityEpoch || 0) === copier.epoch) {
      pin(target.id, target.epoch, copierKnown);
    } else if (targetKnown && (state.pokemonState.get(target.id)?.abilityEpoch || 0) === target.epoch) {
      pin(copierId, copier.epoch, targetKnown);
    }
  });

  return names.size ? history : state.abilityHistoryState;
};

export const parseHackmonsInferenceEvents = (
  stepQueue: string[],
  battleId?: string,
  knownTeam?: KnownTeamMember[],
): {
  events: HackmonsInferenceEvent[];
  ignoredEventCount: number;
  pendingIllusionSlots: string[];
} => {
  const { steps, unresolvedNames, pendingSlots } = resolveIllusion(stepQueue || [], knownTeam || []);
  const chunks = chunkStepQueueTurns(steps, true);

  if (!chunks.length) {
    return { events: [], ignoredEventCount: 0, pendingIllusionSlots: [] };
  }

  const cached = battleId ? ParserStateCache.get(battleId) : null;

  // a reload/rejoin rebuilds stepQueue from scratch -- if the previously-parsed content isn't a
  // literal prefix of the new one anymore, the saved walk state is for a different timeline and must
  // be discarded (full reparse) rather than resumed from
  const canResume = !!cached && isStepQueuePrefix(cached.cachedStepQueue, steps);

  // the *last* chunk is always treated as still "open" (more steps may get appended to the same turn
  // before the next `|turn|` line arrives), so only chunks before it are ever trusted as "closed" and
  // reused verbatim across calls
  const startIndex = canResume ? Math.min(cached.closedChunkCount, chunks.length - 1) : 0;
  const runningState = canResume ? cloneParserState(cached.state) : createParserState();
  const preLoopState = cloneParserState(runningState);
  const baseClosedEvents = canResume ? cached.closedEvents : [];
  const baseClosedIgnoredCount = canResume ? cached.closedIgnoredCount : 0;

  const chunkEventLists: HackmonsInferenceEvent[][] = [];
  const chunkIgnoredCounts: number[] = [];
  let preLastChunkState = preLoopState;

  for (let i = startIndex; i < chunks.length; i++) {
    const steps = chunks[i];
    const turn = steps.find((step) => step.startsWith('|turn|'))?.split('|')[2];
    const turnNumber = Number(turn) || i;
    const {
      events: chunkEvents,
      ignoredEventCount: chunkIgnoredCount,
    } = processChunk(steps, turnNumber, runningState);

    chunkEventLists.push(chunkEvents);
    chunkIgnoredCounts.push(chunkIgnoredCount);

    // snapshot state as of right before the (new) last chunk begins, for the next incremental resume
    if (i === chunks.length - 2) {
      preLastChunkState = cloneParserState(runningState);
    }
  }

  const lastIndex = chunkEventLists.length - 1;
  const closedEvents = [
    ...baseClosedEvents,
    ...chunkEventLists.slice(0, lastIndex).flat(),
  ];
  const closedIgnoredCount = baseClosedIgnoredCount
    + chunkIgnoredCounts.slice(0, lastIndex).reduce((total, count) => total + count, 0);
  const openEvents = chunkEventLists[lastIndex] || [];
  const openIgnoredCount = chunkIgnoredCounts[lastIndex] || 0;

  if (battleId) {
    ParserStateCache.set(battleId, {
      cachedStepQueue: [...steps],
      closedChunkCount: chunks.length - 1,
      closedEvents,
      closedIgnoredCount,
      state: preLastChunkState,
    });

    if (ParserStateCache.size > 16) {
      ParserStateCache.delete(ParserStateCache.keys().next().value);
    }
  }

  const allEvents = [...closedEvents, ...openEvents];
  const events = unresolvedNames.size
    ? allEvents.filter((event) => !unresolvedNames.has(event.attackerName) && !unresolvedNames.has(event.defenderName))
    : allEvents;

  return {
    events: resolveRevealedAbilities(resolveSwappedItems(events, runningState.itemHistoryState), withTransformedAbilities(runningState, knownTeam || [])),
    ignoredEventCount: closedIgnoredCount + openIgnoredCount + allEvents.length - events.length,
    pendingIllusionSlots: pendingSlots,
  };
};
