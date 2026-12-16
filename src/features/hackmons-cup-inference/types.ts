import { type AbilityName, type ItemName, type MoveName } from '@smogon/calc';
import { type CalcdexPlayerKey } from '@showdex/interfaces/calc';

export type HackmonsInferenceConfidence = 'low' | 'medium' | 'high';

/**
 * Direction a damage event's observed value falls outside the best candidate's modeled roll range.
 *
 * * `'too-high'` -- observed damage exceeds the modeled max, hinting at an uninferred damage-boosting
 *   item/ability (e.g. Choice Band, Life Orb, Huge Power) or an unmodeled move mechanic.
 * * `'too-low'` -- observed damage falls under the modeled min, hinting at an uninferred
 *   damage-reducing item/ability (e.g. Assault Vest, Filter) on whichever side is defending.
 * * Neither case is resolved by this feature yet -- the tag only marks *why* an event didn't fit, so a
 *   later modifier search (see the feature's handoff doc) has something to act on.
 *
 * @since 1.3.0
 */
export type HackmonsDamageOutlier = 'too-high' | 'too-low';
export type HackmonsDamageEffectiveness = 'super' | 'resisted' | 'immune' | 'neutral';
export type HackmonsModifierSlot = 'item' | 'ability';
export type HackmonsModifierScope =
  | 'global-atk'
  | 'global-spa'
  | 'global-def'
  | 'global-spd'
  | 'global-both'
  | 'super-effective-taken'
  | 'resisted-dealt'
  | 'super-effective-dealt'
  | 'moving-last'
  | 'full-hp-taken'
  | 'stab'
  | 'extra-hit'
  | 'ignores-boosts'
  | 'spe'
  | { type: Showdown.TypeName; }
  | { types: Showdown.TypeName[]; }
  | { moveTag: string; };

export interface HackmonsModifierClass {
  id: string;
  slot: HackmonsModifierSlot;
  scope: HackmonsModifierScope;
  multiplier: number;
  representative: string;
  examples: string[];

  /**
   * Whether this class's supporting evidence is direct (hit-shape, effectiveness contradiction, ...)
   * rather than magnitude-outlier based -- bypasses `searchModifierHypotheses()`'s "requires an
   * eliminated outlier" adoption gate the same way Parental Bond and the -ate/Normalize classes do.
   *
   * @since 1.3.0
   */
  directEvidence?: boolean;

  /**
   * Id of another `ModifierCatalog` class whose trigger corroborates this one (e.g. Slow Start's Atk
   * half and Spe half are the same ability, but live in separate damage/speed searches that would
   * otherwise pin each other out of the ability slot). When both fire together, they co-adopt instead
   * of competing.
   *
   * @since 1.3.0
   */
  pairedClassId?: string;

  /**
   * Per-mon disqualifying evidence (extension, spec §11) that rules this class out outright
   * regardless of outlier support -- `'choice-lock'` (two distinct moves used without switching,
   * proving no Choice item) and `'no-recoil'` (Life Orb's unconditional recoil line never observed on
   * a supporting hit).
   *
   * @since 1.3.0
   */
  disqualifiers?: ('choice-lock' | 'no-recoil')[];

  /**
   * A Speed class whose `multiplier` holds only where its `representative`'s condition did at the time
   * (Swift Swim in rain, Unburden once the item is gone, ...): the ability itself is modelled per speed
   * pair instead of a flat multiplier on every one.
   */
  conditionalSpeed?: boolean;
}

export interface HackmonsModifierSelection {
  dirtyAbility: AbilityName | null;
  dirtyItem: ItemName | null;
}

export interface HackmonsUnexplainedOutlier {
  eventId: string;
  turn: number;
  moveName: string;
  outlier: HackmonsDamageOutlier;
  /** Whether the inferred mon dealt the hit (`'attacker'`) or took it (`'defender'`). */
  relation: 'attacker' | 'defender';
  observedDamage: number;
  rollRange: [number, number];
  /**
   * The damage multiplier the hit needed on top of what ANY spread reaches: [observed / highest roll,
   * observed / lowest roll], the upper end null for a KO (its observed damage is only a lower bound).
   */
  neededMultiplier: [number, number | null];
  /**
   * Whether the hit fits some spread on its own (the window holds x1): it conflicts with the spread the
   * OTHER hits need, so the missing effect is on them -- no suspects are listed for this hit then.
   */
  reachableAlone: boolean;
  /** Known items/abilities whose effect on this hit falls in that window (empty when none does). */
  suspects: string[];
}

export interface HackmonsInferredModifier {
  modifier: HackmonsModifierClass;
  adopted: boolean;
  relation: 'attacker' | 'defender';
  supportingEventIds: string[];
  corroboration?: string[];

  /**
   * The nature/IV/EV spread the search converged on when this modifier was assumed true, rather than
   * the published estimate's spread -- which, while the modifier is unconfirmed, compensates for it
   * via free stat investment (e.g. maxing SpDef to explain damage Ice Scales would otherwise account
   * for). Selecting this modifier in the UI should apply this spread alongside the ability/item, so
   * the two stay coherent instead of leaving the compensating assumption stale.
   *
   * @since 1.3.0
   */
  candidateSpread: {
    nature: Showdown.PokemonNature;
    ivs: Showdown.StatsTable;
    evs: Showdown.StatsTable;
  };
  candidateMatches: HackmonsDamageMatch[];
  selection: HackmonsModifierSelection;
}

export interface HackmonsInferenceFieldSnapshot {
  weather?: import('@smogon/calc').Weather | null;
  terrain?: import('@smogon/calc').Terrain | null;
  isMagicRoom?: boolean;
  isWonderRoom?: boolean;
  isGravity?: boolean;

  /**
   * The id of the Pokemon whose Neutralizing Gas was out at the time: every OTHER mon's ability was
   * suppressed. (The calc only suppresses when the holder is one of the hit's two mons.)
   */
  neutralizingGas?: string;
}

/**
 * Side conditions in effect for one player as of a given event.
 *
 * * Screens are a straight damage multiplier and *Tailwind* a speed one, so modelling a past event
 *   with whatever is up RIGHT NOW (as this feature did before) silently mis-scores every event that
 *   happened on the other side of a `-sidestart`/`-sideend`.
 *
 * @since 1.3.0
 */
export interface HackmonsInferenceSideSnapshot {
  isReflect?: boolean;
  isLightScreen?: boolean;
  isAuroraVeil?: boolean;
  isTailwind?: boolean;

  /**
   * Attacker's side only: Helping Hand was used on the attacker this turn (x1.5).
   */
  isHelpingHand?: boolean;
}

export interface HackmonsInferencePokemonSnapshot {
  types?: Showdown.TypeName[];
  typeChanged?: boolean;
  teraType?: Showdown.TypeName | null;
  terastallized?: boolean;

  /**
   * The moves that had dealt damage since this Pokemon terastallized into Stellar, as of this event. Stellar
   * boosts only the first damaging use of each move type (and raises that use's base power to at least 60),
   * so which types were already used decides whether a hit was boosted.
   */
  stellarMoves?: string[];

  /**
   * Whether this Pokemon's ability had been directly revealed (via a `|-ability|` log line) as of
   * this event. Abilities are random in Hackmons Cup, so an unconfirmed `pokemon.ability` is most
   * likely a preset/usage-stats guess -- inference should not let that bias damage rolls.
   *
   * @since 1.3.0
   */
  abilityConfirmed?: boolean;

  /**
   * Whether this Pokemon's item had been directly revealed (via a `-item`/`-enditem` log line, or a
   * `[from] item: X` tag on a damage/heal line) as of this event. Once confirmed, the item is pinned
   * as ground truth and the hypothesis search stops proposing item classes for this mon entirely.
   *
   * @since 1.3.0
   */
  itemConfirmed?: boolean;

  /**
   * The `formatId()`'d item name confirmed via `itemConfirmed`, e.g. `'lifeorb'`.
   *
   * @since 1.3.0
   */
  revealedItem?: string;

  /**
   * Whether this Pokemon had used Roost this turn, which drops its Flying type until the turn ends
   * (a terastallized user keeps it).
   */
  roosted?: boolean;

  /**
   * Whether Smack Down (Thousand Arrows included) or Ingrain had grounded this Pokemon, which lifts a
   * Flying type's Ground immunity until it switches out.
   */
  grounded?: boolean;

  /**
   * Whether this Pokemon had lost its item (`-enditem`: consumed, Knocked Off, popped, ...) as of this
   * event. Until then, an item it has since lost (Showdown keeps it as `prevItem`) was still held.
   */
  itemLost?: boolean;

  /** Embargo suppresses this Pokemon's held item until the effect ends or it switches. */
  embargoed?: boolean;

  /** Item loss can activate Unburden only during the current stay on the field. */
  unburdenActive?: boolean;

  /** The original owner of this Pokemon's raw Speed after Speed Swap. */
  speedSource?: string;

  /**
   * An item consumed by this very hit -- a resist berry (defender) or a Gem (attacker) -- which the
   * log reports just before the damage, and which still applied to it.
   */
  consumedItem?: string;

  /**
   * How many item swaps (Trick, Switcheroo) this Pokemon had been through as of this event; the parser
   * resolves it to `heldItem` once the swap that reveals that epoch's item is logged.
   */
  itemEpoch?: number;

  /**
   * The item held at the time, when a later swap revealed it (null: none) -- the live item is then the
   * swapped-in one and wrong for this event.
   */
  heldItem?: string | null;

  /**
   * The stat Protosynthesis/Quark Drive was boosting at the time (`-start|X|quarkdrivespa` until its
   * `-end` or a switch-out), or null when neither was active.
   */
  boostedStat?: Showdown.StatNameNoHp | null;

  /**
   * Whether Slow Start was halving this Pokemon's Attack & Speed at the time.
   */
  slowStart?: boolean;

  /**
   * Which of this Pokemon's abilities it had at the time: 0 is the one it entered with, and each change
   * since its last switch-in (Skill Swap, Trace, Worry Seed, Entrainment, Gastro Acid, ...) starts the
   * next. The parser resolves it to `revealedAbility` once that epoch's ability is revealed -- before or
   * AFTER this event: an ability doesn't change on its own.
   */
  abilityEpoch?: number;

  /**
   * The ability this Pokemon had at the time, once revealed anywhere in its epoch (`'No Ability'` while
   * suppressed). Takes the place of the live ability, which may be a later epoch's.
   */
  revealedAbility?: string;

  /**
   * Whether Power Trick had swapped this Pokemon's Attack & Defense at the time (the live volatile is
   * whatever it is NOW).
   */
  powerTrick?: boolean;

  /**
   * Whether Tar Shot was on this Pokemon at the time, doubling the Fire damage it takes.
   */
  tarShot?: boolean;

  /**
   * Whether Flash Fire had been lit (a Fire move absorbed) at the time, powering up its Fire moves.
   */
  flashFire?: boolean;

  /** Whether Charge was active before this attack, including charges granted by an ability. */
  charged?: boolean;

  /**
   * Whether Tera Shell forced this hit "not very effective" (logged just before it), so its
   * effectiveness line says nothing about the move's type.
   */
  teraShell?: boolean;

  /**
   * The id of the mon this one had transformed into (Transform, Imposter): its non-HP stats, species,
   * types and ability were that mon's. The parser only keeps such a hit when that mon is the other side.
   */
  transformedInto?: string;
}

export interface HackmonsInferenceAssumptions {
  nature?: Showdown.PokemonNature;
  attackerItem?: string;
  defenderItem?: string;
  notes?: string[];
}

export interface HackmonsInferenceEvent {
  eventType?: 'damage' | 'speed';
  id: string;
  turn: number;
  attackerSlot?: string;
  attackerId: string;
  attackerKey?: CalcdexPlayerKey;
  defenderSlot?: string;
  defenderId: string;
  defenderKey?: CalcdexPlayerKey;
  attackerName: string;
  defenderName: string;
  moveName: MoveName;
  slowerMoveName?: MoveName;
  residualEffect?: string;
  damage?: number;
  attackerStartHp?: number;
  attackerMaxHp?: number;
  startHp?: number;
  endHp?: number;
  maxHp?: number;
  crit?: boolean;
  multiHit?: boolean;
  hits?: number;
  effectiveness?: HackmonsDamageEffectiveness;
  speedOrderSuppressed?: boolean;

  /**
   * Speed events only: the order was decided under Trick Room. The parser has already swapped the
   * pair, so the attacker is still the one with the higher Speed -- but it moved second, so it's the
   * defender's (first mover's) priority that a silent raise could explain.
   */
  trickRoom?: boolean;

  /**
   * Whether the attacker was Dynamaxed when this move was used. A literal Max move can occur in
   * Hackmons Cup's random move pool at its placeholder power, so this must come from the log state
   * rather than the move name alone.
   */
  attackerDynamaxed?: boolean;

  /**
   * Raw per-hit damage values for this move use, in landing order. Populated alongside the
   * aggregated `damage` total; used to detect Parental Bond's distinctive 2-hit (~100% + ~25%)
   * shape, and as the hit count for a multi-hit move Showdown logs no `-hitcount` line for (smart
   * targeting suppresses it, so `multiHit`/`hits` are both falsy for e.g. Dragon Darts).
   *
   * @since 1.3.0
   */
  hitDamages?: number[];

  /**
   * Which of this move use's hits crit, in landing order (parallel to `hitDamages`). A multi-hit
   * move crits per hit, so `crit` alone (true when ANY hit crit) would model a single critting hit
   * of Triple Axel as all three critting.
   *
   * @since 1.3.0
   */
  critHits?: boolean[];

  /**
   * Whether a `[from] item: X` recoil line was observed on the ATTACKER immediately after this hit
   * (e.g. Life Orb's unconditional 10% recoil). Absence across every supporting event is
   * disqualifying evidence against a Life-Orb-shaped hypothesis (see the recoil-absence exclusion
   * in `inferHackmonsSpread.ts`).
   *
   * @since 1.3.0
   */
  recoilObserved?: boolean;

  /**
   * Which continuous "stint" (time between switch-ins) the attacker was in when this move was used
   * -- two events sharing an `attackerId` but a DIFFERENT move within the SAME stint prove the mon
   * wasn't Choice-locked at the time (a real Choice item can't be un-selected without switching
   * out). Incremented on every switch-in; not reset by fainting/reviving distinctions.
   *
   * @since 1.3.0
   */
  attackerStint?: number;
  defenderStint?: number;

  /**
   * Number of times the attacker has been directly hit by a damaging move prior to this move
   * (persists across switches, unlike boosts/status). Feeds Rage Fist's variable base power.
   *
   * @since 1.3.0
   */
  attackerHitCounter?: number;

  /**
   * Whether no other active mon moved after this hit's attacker this turn -- Analytic's condition (the
   * calc would otherwise guess it from the two mons' Speeds, which the search is varying).
   */
  attackerMovedLast?: boolean;

  /**
   * Whether the target switched in this turn -- Stakeout's condition.
   */
  defenderSwitchedIn?: boolean;

  /**
   * For a move whose power doubles on something earlier in the same turn (*Avalanche*, *Revenge*,
   * *Assurance*, *Payback*, *Bolt Beak*, *Fishious Rend*, *Pursuit*), whether it did here. The damage
   * calc can't see the turn's history (and guesses Payback/Bolt Beak from Speed instead), so the
   * inference sets the logged power explicitly. `undefined` for every other move.
   */
  powerDoubled?: boolean;

  /**
   * Whether this hit was held at 1 HP (Focus Sash, Sturdy, Endure, Focus Band, or False Swipe/Hold
   * Back), so the observed damage is only a lower bound on the real roll -- just like a KO.
   */
  survivalCapped?: boolean;

  /**
   * Number of consecutive prior turns the attacker has successfully landed this exact move. Feeds
   * *Fury Cutter* & *Rollout*'s variable base power, which doubles with each consecutive successful use.
   *
   * @since 1.3.0
   */
  attackerMoveRepeatCount?: number;

  /**
   * Whether the attacker has used *Defense Curl* at some prior point while on the field, doubling
   * *Rollout*'s base power on top of `attackerMoveRepeatCount`'s own consecutive-use scaling.
   *
   * @since 1.3.0
   */
  attackerDefenseCurled?: boolean;
  attackerBoosts?: Showdown.StatsTableNoHp;
  defenderBoosts?: Showdown.StatsTableNoHp;
  attackerStatus?: Showdown.PokemonStatus | '';
  defenderStatus?: Showdown.PokemonStatus | '';
  field?: HackmonsInferenceFieldSnapshot;
  attackerSide?: HackmonsInferenceSideSnapshot;
  defenderSide?: HackmonsInferenceSideSnapshot;

  /**
   * Number of Pokemon fainted on each side as of this event, i.e. `faintCounter`'s "allies fainted"
   * at the time -- *Supreme Overlord* scales its damage off this and it only ever grows, so the live
   * counter over-boosts every earlier event in the log.
   *
   * @since 1.3.0
   */
  attackerFaintCount?: number;
  defenderFaintCount?: number;
  attackerSnapshot?: HackmonsInferencePokemonSnapshot;
  defenderSnapshot?: HackmonsInferencePokemonSnapshot;
  rawLine: string;
}

export interface HackmonsDamageMatch {
  eventId: string;
  turn: number;
  moveName: MoveName;
  observedDamage: number;
  medianDamage?: number;
  logLikelihood: number;
  distance?: number;

  /**
   * Feasibility distance used to identify outliers: `0` whenever the candidate spread can actually
   * produce this observation (i.e. it falls within `rollRange`), and only positive when it's
   * genuinely unreachable by that spread. Distinct from `distance`, which is retained for display
   * purposes even when the observation is already in-range.
   *
   * @since 1.3.0
   */
  rangeDistance?: number;
  maxHp?: number;
  crit?: boolean;
  attackerBoosts?: Showdown.StatsTableNoHp;
  defenderBoosts?: Showdown.StatsTableNoHp;
  attackerStatus?: Showdown.PokemonStatus | '';
  defenderStatus?: Showdown.PokemonStatus | '';
  rollRange?: [min: number, max: number];
  error?: string;

  /**
   * Set when this event's observed damage falls outside the best candidate's modeled roll range --
   * i.e. it didn't factor into the estimate's confidence, but also didn't block the rest of the
   * estimate from publishing (see `inferHackmonsSpread()`'s `shouldPublishEstimate`).
   *
   * @since 1.3.0
   */
  outlier?: HackmonsDamageOutlier | null;
  explainedBy?: string;

  /**
   * Whether this hit KO'd the defender (event `endHp === 0`). A KO's observed damage is truncated at
   * the defender's remaining HP -- the real roll was *at least* the observation -- so distance,
   * in-range, and outlier checks treat it as a one-sided lower bound instead of an exact value
   * (otherwise an overkill hit drags the whole search toward matching the truncated number).
   *
   * @since 1.3.0
   */
  ko?: boolean;

  /**
   * Whether the observation is only a lower bound on the real roll: a KO (see `ko`), or a hit held at
   * 1 HP by Focus Sash/Sturdy/Endure/Focus Band/False Swipe (see the event's `survivalCapped`).
   */
  censored?: boolean;
}

export interface HackmonsExtremalFeasibility {
  high?: HackmonsDamageMatch;
  low?: HackmonsDamageMatch;
  highInfeasible?: boolean;
  lowInfeasible?: boolean;
}

export interface HackmonsSpreadEstimate {
  level: number;
  nature: Showdown.PokemonNature;
  ivs: Showdown.StatsTable;
  evs: Showdown.StatsTable;
  confidence: HackmonsInferenceConfidence;
  confidenceRatio: number;
  score: number;
  selection: HackmonsModifierSelection;
  matches?: HackmonsDamageMatch[];
  inferredModifiers?: HackmonsInferredModifier[];

  /**
   * Every outlier in `matches` that no inferred modifier (adopted or possible) explains, with the
   * multiplier it needed and the known items/abilities that would supply one in that window -- an
   * outlier is never shown with nothing to say about it.
   *
   * @since 1.4.1
   */
  unexplainedOutliers?: HackmonsUnexplainedOutlier[];
}

export interface HackmonsInferenceState {
  events: HackmonsInferenceEvent[];
  estimate?: HackmonsSpreadEstimate | null;
  ignoredEventCount: number;
  assumptions: HackmonsInferenceAssumptions;
  updatedTurn?: number;
  suspectedIllusion?: boolean;

  /**
   * Human-readable Speed bounds derived from observed turn order, e.g. `'Outsped Vaporeon (Spe ≥ 167)'`.
   *
   * * Speed is only ever inferred as a one-sided bound, never an exact value.
   *
   * @since 1.3.0
   */
  speedNotes?: string[];
}

export type HackmonsInferenceMap = Record<string, HackmonsInferenceState>;
