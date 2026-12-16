import {
  type AbilityName,
  type ItemName,
  type MoveName,
  type ShowdexCalcMods,
  Move as SmogonMove,
  calculate,
} from '@smogon/calc';
import {
  PokemonBoosterAbilities,
  PokemonNatures,
  PokemonSpeedReductionItems,
  PokemonSturdyAbilities,
  PokemonTypeAssociativeItems,
} from '@showdex/consts/dex';
import {
  type CalcdexBattleField,
  type CalcdexBattleState,
  type CalcdexPlayerKey,
  type CalcdexPokemon,
} from '@showdex/interfaces/calc';
import {
  calcPokemonSpreadStats,
  createSmogonField,
  createSmogonMove,
  createSmogonPokemon,
} from '@showdex/utils/calc';
import { formatId } from '@showdex/utils/core';
import { logger, runtimer } from '@showdex/utils/debug';
import {
  detectGenFromFormat,
  getDynamicMoveType,
  getGenDexForFormat,
  getMaxMove,
} from '@showdex/utils/dex';
import {
  damageEventLogLikelihood,
  ErrorEventLogLikelihood,
  observedDamagePmf,
  speedEventLogLikelihood,
  type ObservedDamagePmfEntry,
} from './damageLikelihood';
import { NoAbility, isInferenceFormat } from './isInferenceFormat';
import { placeholderItemAtEvent } from './placeholderItem';
import { withoutCalcdexEdits } from './stripCalcdexEdits';
import {
  type HackmonsDamageMatch,
  type HackmonsDamageOutlier,
  type HackmonsUnexplainedOutlier,
  type HackmonsExtremalFeasibility,
  type HackmonsInferredModifier,
  type HackmonsInferenceFieldSnapshot,
  type HackmonsInferenceEvent,
  type HackmonsInferenceMap,
  type HackmonsInferencePokemonSnapshot,
  type HackmonsInferenceSideSnapshot,
  type HackmonsInferenceState,
  type HackmonsModifierClass,
  type HackmonsModifierSelection,
  type HackmonsModifierSlot,
} from './types';

const StatNames: Showdown.StatName[] = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
const DefaultIv = 15;
const DefaultEv = 128;
const CandidateIvs = Array.from({ length: 32 }, (_, i) => i);
const CoordinateCandidateEvs = [0, 32, 64, 96, DefaultEv, 160, 192, 224, 252];
const MaxDamageContextGroups = 48;
const MaxCandidateCount = 4000;
const NeutralNature = 'Serious' as Showdown.PokemonNature;
const CacheVersion = 'likelihood-fit-v26';

// keyed per defending Pokemon `calcdexId` + that mon's event signature, so a new battle log step
// only re-searches the mon(s) whose events actually changed (see inferHackmonsSpread())
const InferenceCache = new Map<string, HackmonsInferenceState>();
const SpeedDependentMoves = new Set(['electroball', 'gyroball']);
const AbilityIgnoringMoves = new Set([
  'gmaxdrumsolo', 'gmaxfireball', 'gmaxhydrosnipe', 'lightthatburnsthesky', 'menacingmoonrazemaelstrom',
  'moongeistbeam', 'photongeyser', 'searingsunrazesmash', 'sunsteelstrike',
]);

// perf audit remedy #4: rolls survive across syncs since an old event's roll doesn't change just because
// a new event appended -- one store per `calcdexId`, each entry keyed by its event's interned context id.
// That context signature carries every participant's ability/item, so a reveal re-keys (and recomputes)
// exactly the events it could change, never reusing a roll computed against a stale ability/item
interface CachedDamageRolls {
  rolls: number[];
  rawRolls?: number[];

  // what scoreCandidate() needs from each event that shares these rolls, keyed by eventObservationKey():
  // pure functions of the rolls and the observation, so they live (and are evicted) with the rolls
  terms?: Map<string, CandidateEventTerm>;
}

interface CandidateEventTerm {
  logLikelihood: number;
  rangeDistance: number;
}

type RollCache = Map<string, CachedDamageRolls>;

const RollCacheStore = new Map<string, RollCache>();
const MaxRollCacheEntriesPerMon = 20_000;

// a roll-cache hit moves its entry to the back of the Map's insertion order, so trimRollCache() evicts the
// least RECENTLY used entries -- the ones the search has stopped visiting -- instead of the oldest ones
const touchRollEntry = (
  rollCache: RollCache,
  rollKey: string,
  entry: CachedDamageRolls,
): void => {
  rollCache.delete(rollKey);
  rollCache.set(rollKey, entry);
};

// run once a mon's whole search is done: trimming DURING it (as this used to, first-in-first-out on
// every insert) evicted entries that same search was about to need again once a long battle's working
// set outgrew the cap, and every one of those came back as a fresh calc -- 98% of a late sync's misses
const trimRollCache = (
  rollCache: RollCache,
): void => {
  const keys = rollCache.keys();

  while (rollCache.size > MaxRollCacheEntriesPerMon) {
    rollCache.delete(keys.next().value);
  }
};

const l = logger('@showdex/features/hackmons-cup-inference/inferHackmonsSpread()');
const lSearchCandidates = logger('@showdex/features/hackmons-cup-inference/inferHackmonsSpread():searchBestCandidates()');
const lSearchModifiers = logger('@showdex/features/hackmons-cup-inference/inferHackmonsSpread():searchModifierHypotheses()');

interface ModifierOverride {
  id: string;
  item?: ItemName;
  ability?: AbilityName;
  speedMultiplier?: number;
}

const ModifierCatalog: HackmonsModifierClass[] = [
  {
    id: 'ability-atk-2',
    slot: 'ability',
    scope: 'global-atk',
    multiplier: 2,
    representative: 'Huge Power',
    examples: ['Huge Power', 'Pure Power'],
  },
  {
    // audit fix A1: split from the old bundled 'item-atk-1.5' (Choice Band + Gorilla Tactics +
    // Hustle) -- Choice Band is a real Choice item (locks, disqualifiable by a lock violation);
    // Gorilla Tactics/Hustle are abilities that don't share that disqualifier (see ability-atk-1.5
    // below). Bundling them under slot 'item' let an item reveal or a lock violation wrongly
    // eliminate the ability-side explanations too.
    id: 'item-atk-1.5',
    slot: 'item',
    scope: 'global-atk',
    multiplier: 1.5,
    representative: 'Choice Band',
    examples: ['Choice Band'],
    disqualifiers: ['choice-lock'],
  },
  {
    // Gorilla Tactics locks like a Choice item; Hustle doesn't. A lock violation can't distinguish
    // the two, so (unlike the item-slot class above) this class carries no disqualifier -- accepted
    // imprecision, per audit finding A1.
    id: 'ability-atk-1.5',
    slot: 'ability',
    scope: 'global-atk',
    multiplier: 1.5,
    representative: 'Gorilla Tactics',
    examples: ['Gorilla Tactics', 'Hustle'],
  },
  {
    id: 'item-atk-1.1',
    slot: 'item',
    scope: 'global-atk',
    multiplier: 1.1,
    representative: 'Muscle Band',
    examples: ['Muscle Band'],
  },
  {
    id: 'item-spa-1.5',
    slot: 'item',
    scope: 'global-spa',
    multiplier: 1.5,
    representative: 'Choice Specs',
    examples: ['Choice Specs'],
    disqualifiers: ['choice-lock'],
  },
  {
    id: 'item-spa-1.1',
    slot: 'item',
    scope: 'global-spa',
    multiplier: 1.1,
    representative: 'Wise Glasses',
    examples: ['Wise Glasses'],
  },
  {
    id: 'item-both-1.3',
    slot: 'item',
    scope: 'global-both',
    multiplier: 1.3,
    representative: 'Life Orb',
    examples: ['Life Orb'],
    disqualifiers: ['no-recoil'],
  },
  {
    id: 'ability-atk-0.5',
    slot: 'ability',
    scope: 'global-atk',
    multiplier: 0.5,
    representative: 'Slow Start',
    examples: ['Slow Start'],
    // audit fix A2: Slow Start's Atk half and Spe half are the SAME ability but live in separate
    // damage/speed searches -- without this link, adopting one pins the ability slot and permanently
    // blocks the other from ever co-adopting, even though observing both is the strongest possible
    // signature. See the `additionallyPinned` computation in inferHackmonsSpread().
    pairedClassId: 'ability-spe-0.5',
  },
  {
    id: 'ability-def-2',
    slot: 'ability',
    scope: 'global-def',
    multiplier: 2,
    representative: 'Fur Coat',
    examples: ['Fur Coat'],
  },
  {
    id: 'ability-special-taken-0.5',
    slot: 'ability',
    scope: 'global-spd',
    multiplier: 0.5,
    representative: 'Ice Scales',
    examples: ['Ice Scales'],
  },
  {
    id: 'item-spd-1.5',
    slot: 'item',
    scope: 'global-spd',
    multiplier: 1.5,
    representative: 'Assault Vest',
    examples: ['Assault Vest'],
  },
  {
    id: 'ability-se-taken-0.75',
    slot: 'ability',
    scope: 'super-effective-taken',
    multiplier: 0.75,
    representative: 'Filter',
    examples: ['Filter', 'Solid Rock', 'Prism Armor'],
  },
  {
    id: 'ability-full-hp-taken-0.5',
    slot: 'ability',
    scope: 'full-hp-taken',
    multiplier: 0.5,
    representative: 'Multiscale',
    examples: ['Multiscale', 'Shadow Shield'],
  },
  {
    id: 'ability-shadow-shield',
    slot: 'ability',
    scope: 'full-hp-taken',
    multiplier: 0.5,
    representative: 'Shadow Shield',
    examples: ['Shadow Shield'],
  },
  {
    id: 'ability-thickfat-fireice-0.5',
    slot: 'ability',
    scope: { types: ['Fire', 'Ice'] },
    multiplier: 0.5,
    representative: 'Thick Fat',
    examples: ['Thick Fat'],
  },
  {
    // Heatproof and Water Bubble's defensive half are damage-indistinguishable (both Fire ×0.5
    // taken) -- merged into one class, same policy as Filter/Solid Rock/Prism Armor above. NOT
    // merged with Purifying Salt below: that's a different type (Ghost), not a shape match.
    id: 'ability-heatproof-fire-taken-0.5',
    slot: 'ability',
    scope: { type: 'Fire' },
    multiplier: 0.5,
    representative: 'Heatproof',
    examples: ['Heatproof', 'Water Bubble'],
  },
  {
    id: 'ability-purifyingsalt-ghost-taken-0.5',
    slot: 'ability',
    scope: { type: 'Ghost' },
    multiplier: 0.5,
    representative: 'Purifying Salt',
    examples: ['Purifying Salt'],
  },
  {
    // `too-high` twin (spec §4 Group 2's last row, cataloged since the original slice but never
    // implemented until this audit): the candidate as DEFENDER takes MORE than max roll from a Fire
    // hit. Separate class from Dry Skin below -- different multiplier, not damage-indistinguishable.
    id: 'ability-fluffy-fire-taken-2',
    slot: 'ability',
    scope: { type: 'Fire' },
    multiplier: 2,
    representative: 'Fluffy',
    examples: ['Fluffy'],
  },
  {
    id: 'ability-dryskin-fire-taken-1.25',
    slot: 'ability',
    scope: { type: 'Fire' },
    multiplier: 1.25,
    representative: 'Dry Skin',
    examples: ['Dry Skin'],
  },
  {
    // offensive half of Water Bubble -- a second multiplier tier alongside the ×1.3/×1.5
    // type-boost-ability template below (that template is parameterized per-type at one multiplier
    // each; ×2 needs its own entry rather than a third generated tier for a single type)
    id: 'ability-waterbubble-water-dealt-2',
    slot: 'ability',
    scope: { type: 'Water' },
    multiplier: 2,
    representative: 'Water Bubble',
    examples: ['Water Bubble'],
  },
  {
    // attacker-side mirror of Filter/Solid Rock's defender-side 'super-effective-taken' scope --
    // cheaper than the deferred Expert Belt (spec §4 Group 3) since effectiveness is already parsed
    id: 'ability-tintedlens-resisted-dealt-2',
    slot: 'ability',
    scope: 'resisted-dealt',
    multiplier: 2,
    representative: 'Tinted Lens',
    examples: ['Tinted Lens'],
  },
  {
    id: 'item-superdealt-1.2',
    slot: 'item',
    scope: 'super-effective-dealt',
    multiplier: 1.2,
    representative: 'Expert Belt',
    examples: ['Expert Belt'],
  },
  {
    id: 'ability-analytic',
    slot: 'ability',
    scope: 'moving-last',
    multiplier: 1.3,
    representative: 'Analytic',
    examples: ['Analytic'],
  },
  {
    // first species-conditional class: proposeWhen (see ModifierProposalRules) reads
    // `dex.species.get(...).nfe`, the same dex-accessor pattern used throughout this file rather
    // than hand-rolling an NFE species list
    id: 'item-eviolite-defspd-1.5',
    slot: 'item',
    scope: 'global-both',
    multiplier: 1.5,
    representative: 'Eviolite',
    examples: ['Eviolite'],
  },
  {
    id: 'item-spe-1.5',
    slot: 'item',
    scope: 'spe',
    multiplier: 1.5,
    representative: 'Choice Scarf',
    examples: ['Choice Scarf'],
    disqualifiers: ['choice-lock'],
  },
  {
    id: 'item-spe-0.5',
    slot: 'item',
    scope: 'spe',
    multiplier: 0.5,
    representative: 'Iron Ball',
    examples: ['Iron Ball', 'Power Anklet', 'Power Weight', 'Power Bracer', 'Power Belt', 'Power Lens', 'Power Band', 'Macho Brace'],
  },
  {
    id: 'ability-spe-0.5',
    slot: 'ability',
    scope: 'spe',
    multiplier: 0.5,
    representative: 'Slow Start',
    examples: ['Slow Start'],
    pairedClassId: 'ability-atk-0.5',
  },
  // never logged, and doubling Speed only under a condition -- read as a flat Scarf, rain turns and
  // dry ones contradict each other
  ...([
    ['rain', 'Swift Swim', 2],
    ['sun', 'Chlorophyll', 2],
    ['sand', 'Sand Rush', 2],
    ['snow', 'Slush Rush', 2],
    ['electricterrain', 'Surge Surfer', 2],
    ['itemlost', 'Unburden', 2],
    ['status', 'Quick Feet', 1.5],
  ] as const).map(([condition, ability, multiplier]): HackmonsModifierClass => ({
    id: `ability-spe-${multiplier}-${condition}`,
    slot: 'ability',
    scope: 'spe',
    multiplier,
    representative: ability,
    examples: [ability],
    conditionalSpeed: true,
  })),
];

const modifierById = (
  id: string,
): HackmonsModifierClass => ModifierCatalog.find((modifier) => modifier.id === id);

// Group 3 (scoped offensive boosts, T2): unlike Groups 1/2/5's fixed catalog, "one type x1.2/x1.5"
// is a template parameterized by whichever type the evidence points at, so its classes are generated
// on demand (see itemTypeBoostClass()/abilityTypeBoostClass()) rather than listed in ModifierCatalog.
// Representative real items/abilities per type -- Plates cover every type but Normal (Silk Scarf);
// Transistor-class abilities only exist for these four types in the actual games.
const TypeBoostItemByType: Partial<Record<Showdown.TypeName, ItemName>> = {
  Normal: 'Silk Scarf',
  Fighting: 'Fist Plate',
  Flying: 'Sky Plate',
  Poison: 'Toxic Plate',
  Ground: 'Earth Plate',
  Rock: 'Stone Plate',
  Bug: 'Insect Plate',
  Ghost: 'Spooky Plate',
  Steel: 'Iron Plate',
  Fire: 'Flame Plate',
  Water: 'Splash Plate',
  Grass: 'Meadow Plate',
  Electric: 'Zap Plate',
  Psychic: 'Mind Plate',
  Ice: 'Icicle Plate',
  Dragon: 'Draco Plate',
  Dark: 'Dread Plate',
  Fairy: 'Pixie Plate',
} as Partial<Record<Showdown.TypeName, ItemName>>;

const TypeBoostAbilityByType: Partial<Record<Showdown.TypeName, AbilityName>> = {
  Electric: 'Transistor',
  Rock: 'Rocky Payload',
  Steel: 'Steelworker',
  Dragon: 'Dragon\'s Maw',
} as Partial<Record<Showdown.TypeName, AbilityName>>;

// audit fix A3: Transistor was nerfed from x1.5 to x1.3 in gen 9 (SV) -- the generator previously
// hardcoded x1.5 for every type, mislabeling the Electric entry's class id/multiplier even though the
// damage math itself was correct (the calc applies the real 'Transistor' ability, not this constant).
const TypeBoostAbilityMultiplierByType: Partial<Record<Showdown.TypeName, number>> = {
  Electric: 1.3,
};

const TypeBoostAbilityExtraExamplesByType: Partial<Record<Showdown.TypeName, string[]>> = {
  Steel: ['Steely Spirit'],
};

// PokemonTypeAssociativeItems mixes boosting items with type-changers (Drives/Memories, out of scope
// here -- they don't boost damage) and resistance berries (one-shot, announce themselves via
// |-enditem|, also out of scope per the spec's §2) -- filter both out to leave just the classic
// x1.2 type-boost items for the modifier class's display-only `examples` list
const ExcludedTypeBoostItemSuffixes = ['Berry', 'Memory', 'Drive'];

const typeBoostItemExamples = (
  type: Showdown.TypeName,
): string[] => {
  const examples = (Object.entries(PokemonTypeAssociativeItems) as [string, Showdown.TypeName][])
    .filter(([item, itemType]) => (
      itemType === type && !ExcludedTypeBoostItemSuffixes.some((suffix) => item.endsWith(suffix))
    ))
    .map(([item]) => item);

  return examples.length ? examples : [TypeBoostItemByType[type]].filter(Boolean);
};

const itemTypeBoostClass = (
  type: Showdown.TypeName,
): HackmonsModifierClass => ({
  id: `item-type-${formatId(type)}-1.2`,
  slot: 'item',
  scope: { type },
  multiplier: 1.2,
  representative: TypeBoostItemByType[type],
  examples: typeBoostItemExamples(type),
});

const abilityTypeBoostClass = (
  type: Showdown.TypeName,
): HackmonsModifierClass => {
  const multiplier = TypeBoostAbilityMultiplierByType[type] || 1.5;

  return {
    id: `ability-type-${formatId(type)}-${multiplier}`,
    slot: 'ability',
    scope: { type },
    multiplier,
    representative: TypeBoostAbilityByType[type],
    examples: [TypeBoostAbilityByType[type], ...(TypeBoostAbilityExtraExamplesByType[type] || [])],
  };
};

const AdaptabilityModifier: HackmonsModifierClass = {
  id: 'ability-stab-2',
  slot: 'ability',
  scope: 'stab',
  multiplier: 2,
  representative: 'Adaptability',
  examples: ['Adaptability'],
};

// Group 4 (-ate abilities, T4): unlike Group 3's damage-only scoping, these retype Normal moves to
// `scope.type` AND boost them x1.2 -- both effects come straight from @smogon/calc's own (dex-accurate)
// ability mechanic once `representative` is set as the candidate's ability override, so there's no
// separate multiplier/retype math to write here, same as every other real-ability class above.
const AteModifierByType: Partial<Record<Showdown.TypeName, HackmonsModifierClass>> = {
  Fairy: {
    id: 'ability-ate-fairy', slot: 'ability', scope: { type: 'Fairy' }, multiplier: 1.2, representative: 'Pixilate', examples: ['Pixilate'], directEvidence: true,
  },
  Flying: {
    id: 'ability-ate-flying', slot: 'ability', scope: { type: 'Flying' }, multiplier: 1.2, representative: 'Aerilate', examples: ['Aerilate'], directEvidence: true,
  },
  Ice: {
    id: 'ability-ate-ice', slot: 'ability', scope: { type: 'Ice' }, multiplier: 1.2, representative: 'Refrigerate', examples: ['Refrigerate'], directEvidence: true,
  },
  Electric: {
    id: 'ability-ate-electric', slot: 'ability', scope: { type: 'Electric' }, multiplier: 1.2, representative: 'Galvanize', examples: ['Galvanize'], directEvidence: true,
  },
};

// Normalize (Group 4's mirror): turns every OTHER type of move into Normal (same x1.2 boost)
const NormalizeModifier: HackmonsModifierClass = {
  id: 'ability-normalize',
  slot: 'ability',
  scope: { type: 'Normal' },
  multiplier: 1.2,
  representative: 'Normalize',
  examples: ['Normalize'],
  directEvidence: true,
};

const modifierOverrideFromClass = (
  modifier: HackmonsModifierClass,
): ModifierOverride => ({
  id: modifier.id,
  ...(modifier.slot === 'item' ? { item: modifier.representative as ItemName } : null),
  ...(modifier.slot === 'ability' ? { ability: modifier.representative as AbilityName } : null),
  ...(modifier.slot === 'ability' && modifier.scope === 'spe' && !modifier.conditionalSpeed
    ? { speedMultiplier: modifier.multiplier }
    : null),
});

// null leaves the live ability & item -- revealed, else none (see NoAbility) -- as the search modelled them
const modifierSelectionFromOverride = (
  override?: ModifierOverride,
): HackmonsModifierSelection => ({
  dirtyAbility: override?.ability || null,
  dirtyItem: override?.item || null,
});

// combines a damage-side and speed-side adopted modifier (e.g. Huge Power + Iron Ball) into one
// override -- each targets a different facet (item/ability/speedMultiplier) so there's nothing to
// resolve conflict-wise, just union the fields; `undefined` entries (nothing adopted on that side)
// are skipped
const mergeModifierOverrides = (
  ...overrides: ModifierOverride[]
): ModifierOverride => overrides.filter(Boolean).reduce((merged, override) => ({
  id: merged.id ? `${merged.id}+${override.id}` : override.id,
  item: merged.item || override.item,
  ability: merged.ability || override.ability,
  speedMultiplier: merged.speedMultiplier || override.speedMultiplier,
}), {} as ModifierOverride);

const formatModifierScope = (
  scope: HackmonsModifierClass['scope'],
): string => {
  if (typeof scope !== 'string') {
    if ('type' in scope) {
      return scope.type;
    }

    if ('types' in scope) {
      return scope.types.join('/');
    }

    return scope.moveTag;
  }

  return scope === 'stab' ? 'STAB' : scope;
};

const formatModifierEffect = (
  modifier: HackmonsModifierClass,
): string => {
  if (modifier.scope === 'ignores-boosts') {
    return 'ignores the opponent\'s stat stages';
  }

  if (modifier.conditionalSpeed) {
    return `spe ×${modifier.multiplier} while its condition holds`;
  }

  const scopeLabel = formatModifierScope(modifier.scope);
  const isDamageTakenReduction = modifier.multiplier < 1 && (
    modifier.scope === 'global-def'
      || modifier.scope === 'global-spd'
      || modifier.scope === 'global-both'
      || modifier.scope === 'super-effective-taken'
      || modifier.scope === 'full-hp-taken'
      || (typeof modifier.scope !== 'string' && modifier.id.includes('-taken-'))
  );

  if (!isDamageTakenReduction) {
    return `${scopeLabel} ×${modifier.multiplier}`;
  }

  if (modifier.scope === 'global-def') {
    return `physical damage ×${modifier.multiplier} taken`;
  }

  if (modifier.scope === 'global-spd') {
    return `special damage ×${modifier.multiplier} taken`;
  }

  if (modifier.scope === 'global-both') {
    return `damage ×${modifier.multiplier} taken`;
  }

  return `${scopeLabel} damage ×${modifier.multiplier} taken`;
};

const blankSpread = (value: number): Showdown.StatsTable => StatNames.reduce((output, stat) => {
  output[stat] = value;
  return output;
}, {} as Showdown.StatsTable);

const normalizeName = (value: string): string => formatId((value || '').replace(/^p[1-4][a-d]?\s*:?\s*/i, ''));
const normalizeLogId = (value: string): string => formatId(value || '').replace(/^p([1-4])[a-d]/i, 'p$1');
const normalizePokemonText = (value: string): string[] => [
  normalizeName(value),
  normalizeLogId(value),
].filter(Boolean);

const findPokemonByLogName = (
  state: CalcdexBattleState,
  logName: string,
  playerKeyHint?: CalcdexPlayerKey,
  logId?: string,
): {
  playerKey: CalcdexPlayerKey;
  pokemon: CalcdexPokemon;
} => {
  const side = logName.match(/^p([1-4])/i)?.[0] as CalcdexPlayerKey;
  const idSide = logId?.match(/^p([1-4])/i)?.[0] as CalcdexPlayerKey;
  const wanted = [
    ...normalizePokemonText(logName),
    ...normalizePokemonText(logId),
  ];
  const preferredKeys = (playerKeyHint ? [playerKeyHint] : side ? [side] : idSide ? [idSide] : []) as CalcdexPlayerKey[];
  const keys = [
    ...preferredKeys,
    ...(['p1', 'p2', 'p3', 'p4'] as CalcdexPlayerKey[]).filter((key) => !preferredKeys.includes(key)),
  ];

  for (const playerKey of keys) {
    const pokemon = state?.[playerKey]?.pokemon?.find((p) => [
      p.ident,
      p.searchid,
      p.name,
      p.speciesForme,
      p.transformedForme,
    ].some((name) => {
      const normalized = normalizePokemonText(name);

      return wanted.some((value) => (
        normalized.some((candidate) => (
          candidate === value
            || candidate.startsWith(value)
            || value.startsWith(candidate)
            || candidate.includes(value)
        ))
      ));
    }));

    if (pokemon) {
      return { playerKey, pokemon };
    }
  }

  return null;
};

const reduceCombinedRolls = (
  distribution: number[],
  scaleValue: number,
): number[] => {
  const nextLength = distribution.length / scaleValue;
  const reduced = [];
  const [firstRoll] = distribution;
  reduced[0] = firstRoll;
  reduced[nextLength - 1] = distribution[distribution.length - 1];

  for (let i = 1; i < nextLength - 1; i++) {
    reduced[i] = distribution[Math.round(i * scaleValue + scaleValue / 2)];
  }

  return reduced;
};

const combineDamageDistributions = (
  distributions: number[][],
): number[] => {
  let combined = [0];
  const numRolls = distributions[0]?.length || 0;
  const numAccuracy = (numRolls === 16 && distributions.length === 3) ? 3 : 2;

  for (let i = 0; i < distributions.length; i++) {
    combined = combined
      .flatMap((left) => distributions[i].map((right) => left + right))
      .sort((a, b) => a - b);

    if (i >= numAccuracy) {
      combined = reduceCombinedRolls(combined, distributions[i].length);
    }
  }

  return combined;
};

// each hit's own roll distribution, which @smogon/calc only reports for a multi-hit move (a single
// hit comes back as one flat array). Lets a partially-critting multi-hit move take each hit's rolls
// from whichever of the crit/non-crit calcs actually applies to that hit.
const extractHitDistributions = (result: unknown): number[][] => {
  const damage = (result as { damage?: unknown; })?.damage;

  if (!Array.isArray(damage) || typeof damage[0] === 'number') {
    return [];
  }

  return damage
    .filter((part): part is number[] => Array.isArray(part))
    .map((part) => part.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)))
    .filter((part) => part.length);
};

const extractDamageRolls = (result: unknown): number[] => {
  const damage = (result as { damage?: unknown; })?.damage;

  if (typeof damage === 'number') {
    return [damage];
  }

  if (!Array.isArray(damage)) {
    return [];
  }

  if (typeof damage[0] === 'number') {
    const flat = damage.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

    if (flat.length >= 16) {
      return flat;
    }

    if (flat.length >= 2) {
      return [flat.reduce((total, value) => total + value, 0)];
    }

    return flat;
  }

  const distributions = damage
    .filter((part): part is number[] => Array.isArray(part))
    .map((part) => part.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)))
    .filter((part) => part.length);

  if (!distributions.length) {
    return [];
  }

  return combineDamageDistributions(distributions);
};

const convertRollsForObservedHp = (
  state: CalcdexBattleState,
  rolls: number[],
  observedMaxHp: number,
  defender: unknown,
): number[] => {
  if (!state.rules?.hpPercentage) {
    return rolls;
  }

  const candidateMaxHp = (
    observedMaxHp === 100
      ? (defender as { rawStats?: Partial<Showdown.StatsTable>; })?.rawStats?.hp
      : observedMaxHp
  );

  if (!candidateMaxHp) {
    return rolls;
  }

  return rolls.map((roll) => Math.round((roll / candidateMaxHp) * 100));
};

const normalizeObservedDamage = (
  state: CalcdexBattleState,
  damage: number,
  maxHp: number,
): number => {
  if (!state.rules?.hpPercentage || !maxHp) {
    return damage;
  }

  return Math.round((damage / maxHp) * 100);
};

const medianDamageRoll = (
  rolls: number[],
): number => {
  if (!rolls.length) {
    return null;
  }

  const sorted = [...rolls].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

const medianDamagePmf = (
  pmf: ObservedDamagePmfEntry[],
): number => {
  let cumulative = 0;

  for (const entry of pmf) {
    cumulative += entry.p;

    if (cumulative >= 0.5) {
      return entry.value;
    }
  }

  return pmf.at(-1)?.value ?? null;
};

const cloneBoostSnapshot = (
  boosts?: Partial<Showdown.StatsTableNoHp>,
): Showdown.StatsTableNoHp => ({
  atk: boosts?.atk || 0,
  def: boosts?.def || 0,
  spa: boosts?.spa || 0,
  spd: boosts?.spd || 0,
  spe: boosts?.spe || 0,
});

const applyEventHp = (
  pokemon: CalcdexPokemon,
  hp?: number,
  maxHp?: number,
): CalcdexPokemon => {
  if (typeof hp !== 'number' || typeof maxHp !== 'number' || !maxHp) {
    return pokemon;
  }

  const spreadHp = pokemon.spreadStats?.hp || pokemon.maxhp || maxHp;
  const dirtyHp = maxHp === spreadHp
    ? hp
    : Math.floor((hp / maxHp) * spreadHp);

  return {
    ...pokemon,
    hp,
    maxhp: maxHp,
    dirtyHp,
    // createSmogonPokemon substitutes Pressure when the live Multiscale/Shadow Shield toggle is off.
    abilityToggled: PokemonSturdyAbilities.includes(pokemon.ability) ? hp === maxHp : pokemon.abilityToggled,
  };
};

// Supreme Overlord / Last Respects scale off how many allies had fainted AT THE TIME -- a counter
// that only grows, so the live value over-boosts every earlier event in the log
const applyEventFaintCount = (
  pokemon: CalcdexPokemon,
  faintCount?: number,
): CalcdexPokemon => (
  typeof faintCount === 'number'
    ? { ...pokemon, faintCounter: faintCount, dirtyFaintCounter: null }
    : pokemon
);

// screens are a flat damage multiplier and Tailwind feeds the speed-based moves, so a past event has
// to be calculated against the side conditions that were up when it happened, not the current ones
// both participants of a past event were on the field when it happened, so its calc sees the side as
// createSmogonField() treats an active mon's: hazards already spent (their chip is in the event's own
// start HP). Only Tera Shell reads them in the calc, and otherwise they'd follow whichever mon is
// selected NOW -- which has nothing to do with the event.
const applyEventPlayerSide = (
  player: CalcdexBattleState[CalcdexPlayerKey],
  snapshot?: HackmonsInferenceSideSnapshot,
): CalcdexBattleState[CalcdexPlayerKey] => (
  player
    ? {
      ...player,
      side: {
        ...player.side,
        ...(snapshot ? {
          isReflect: !!snapshot.isReflect,
          isLightScreen: !!snapshot.isLightScreen,
          isAuroraVeil: !!snapshot.isAuroraVeil,
          isTailwind: !!snapshot.isTailwind,
        } : null),
        // the rest of the side is LIVE state (this turn's volatiles): the hit landed, so it wasn't
        // protected; Helping Hand is the hit's own; Pursuit & Analytic already read the turn per hit
        isProtected: false,
        isHelpingHand: !!snapshot?.isHelpingHand,
        isSwitching: undefined,
        spikes: 0,
        isSR: false,
      },
    }
    : player
);

const applyEventFieldSnapshot = (
  field: CalcdexBattleField,
  snapshot?: HackmonsInferenceFieldSnapshot,
): CalcdexBattleField => ({
  ...field,
  ...snapshot,
  autoWeather: null,
  autoTerrain: null,
  dirtyWeather: null,
  dirtyTerrain: null,
});

const itemSuppressed = (
  field?: HackmonsInferenceFieldSnapshot,
  snapshot?: HackmonsInferencePokemonSnapshot,
): boolean => !!(field?.isMagicRoom || snapshot?.embargoed);

const gasSuppressesAbility = (
  field: HackmonsInferenceFieldSnapshot,
  pokemonId: string,
  pokemon: CalcdexPokemon,
  snapshot?: HackmonsInferencePokemonSnapshot,
): boolean => {
  if (!field?.neutralizingGas || field.neutralizingGas === pokemonId || pokemon?.ability === 'Neutralizing Gas') {
    return false;
  }

  const shield = formatId(pokemon?.item) === 'abilityshield'
    || (!snapshot?.itemLost && snapshot?.heldItem === undefined && snapshot?.revealedItem === 'abilityshield');

  return !shield || itemSuppressed(field, snapshot);
};

// the item held at the time of the event: one this very hit consumed (a resist berry, a Gem), else what a
// later Trick/Switcheroo revealed it held then, else one the mon only lost later (Showdown keeps it as
// prevItem), else whatever it holds now. No snapshot reads as the parser's default: nothing lost yet.
const applyEventItem = (
  pokemon: CalcdexPokemon,
  snapshot?: HackmonsInferencePokemonSnapshot,
): CalcdexPokemon => {
  if (!snapshot?.consumedItem && snapshot?.heldItem !== undefined) {
    return { ...pokemon, item: (snapshot.heldItem || '') as ItemName, dirtyItem: null };
  }

  const eventItem = (snapshot?.consumedItem as ItemName)
    || (!snapshot?.itemLost && snapshot?.revealedItem === 'abilityshield' && 'Ability Shield' as ItemName)
    || (!snapshot?.itemLost && !pokemon?.item && pokemon?.prevItem)
    || null;

  return eventItem ? { ...pokemon, item: eventItem, dirtyItem: null } : pokemon;
};

const applyEventPokemonSnapshot = (
  format: string,
  pokemon: CalcdexPokemon,
  snapshot?: HackmonsInferencePokemonSnapshot,
): CalcdexPokemon => {
  if (!snapshot) {
    return applyEventItem({ ...pokemon, volatiles: {} }, snapshot);
  }

  const dex = getGenDexForFormat(format);
  // the live transformedForme is whatever the mon has transformed into NOW and would reshape past events;
  // a copier's event-time species comes in as its speciesForme instead (eventCalcBase())
  const speciesTypes = dex?.species.get(pokemon.speciesForme as never)?.types as Showdown.TypeName[];
  const eventTypes = snapshot.typeChanged && snapshot.types?.length
    ? snapshot.types
    : speciesTypes?.length
      ? speciesTypes
      : pokemon.types;
  // a Roosting pure Flying type is left Normal (gen 5+, sim Pokemon.getTypes())
  const roostedTypes = snapshot.roosted && !snapshot.terastallized
    ? eventTypes?.filter((type) => type !== 'Flying')
    : null;
  const types = roostedTypes ? (roostedTypes.length ? roostedTypes : ['Normal'] as Showdown.TypeName[]) : eventTypes;
  // the ability it had AT the event (its epoch's reveal, before or after), not whatever it has now
  const eventAbility = (snapshot.revealedAbility as AbilityName) || null;
  const abilityId = formatId(eventAbility || pokemon.dirtyAbility || pokemon.ability);
  // the types a Stellar Pokemon had already used AT the event, not the ones it has used by now: only the first
  // damaging move of each type is boosted
  const stellarMoveMap: CalcdexPokemon['stellarMoveMap'] = {};

  (snapshot.stellarMoves || []).forEach((moveName) => {
    const moveType = dex?.moves.get(formatId(moveName) as never)?.type as Showdown.TypeName;

    if (moveType && !stellarMoveMap[moveType]) {
      stellarMoveMap[moveType] = moveName as MoveName;
    }
  });

  // Protosynthesis/Quark Drive & Slow Start were on (or not) at the time of the event, whatever they are
  // now -- left to the live values, a boost active NOW was granted to every earlier hit
  const booster = PokemonBoosterAbilities.some((ability) => formatId(ability) === abilityId);
  const abilityToggled = booster
    ? !!snapshot.boostedStat
    : abilityId === 'slowstart'
      ? !!snapshot.slowStart
      : abilityId === 'flashfire'
        ? !!snapshot.flashFire
        : snapshot.typeChanged && ['protean', 'libero'].includes(abilityId)
          ? false
          : pokemon.abilityToggled;

  return applyEventItem({
    ...pokemon,
    transformedForme: null,
    transformedBaseStats: null,
    transformedLevel: null,
    types: types?.length ? [...types] : pokemon.types,
    dirtyTypes: [],
    teraType: snapshot.teraType || null,
    dirtyTeraType: null,
    terastallized: !!snapshot.terastallized,
    stellarMoveMap,
    abilityToggled,
    ...(eventAbility ? { ability: eventAbility, dirtyAbility: null } : null),
    // createSmogonPokemon() reads Power Trick off the volatiles (and Salt Cure, end-of-turn only)
    volatiles: snapshot.powerTrick ? { powertrick: ['powertrick'] } as unknown as CalcdexPokemon['volatiles'] : {},
    ...(booster ? { boostedStat: snapshot.boostedStat || null, dirtyBoostedStat: null } : null),
  }, snapshot);
};

const applyInferencePokemonAssumptions = (
  pokemon: CalcdexPokemon,
  snapshot?: HackmonsInferencePokemonSnapshot,
  neutralizeUnconfirmedAbility?: boolean,
  modifierOverride?: ModifierOverride,
): CalcdexPokemon => ({
  ...pokemon,

  // Hackmons Cup item/ability are random. Until this feature explicitly infers them, do not let
  // preset-suggested overrides bias spread inference damage rolls. A preset-suggested `ability` (as
  // opposed to a confirmed reveal from a `|-ability|` log line) is just as much of an unearned bias as
  // a `dirtyAbility` override, so the search-candidate mon's ability is neutralized until confirmed.
  dirtyAbility: null,
  dirtyItem: null,
  abilityToggled: (modifierOverride?.ability || pokemon.ability) === 'Unburden'
    ? !!(snapshot?.unburdenActive ?? snapshot?.itemLost)
    : !!pokemon.ability && pokemon.abilityToggled,
  dirtyBoostedStat: null,

  // the event's own stat stages (e.g. a self-inflicted Def/SpDef drop from Armor Cannon) are set
  // explicitly via `boosts: event.(attacker|defender)Boosts` in evaluateCandidateEvent(), but
  // createSmogonPokemon() reads `dirtyBoosts` in PREFERENCE to `boosts` -- and dirtyBoosts is set by
  // manual Calcdex boost edits (PokeStats arrows), which persist on the live mon across syncs. Left
  // uncleared, a user's current boost override silently replaces the HISTORICAL stages on every past
  // event's calc, skewing modeled ranges (e.g. falsely tripping the too-high outlier tagger on a hit
  // that landed under a real self-inflicted drop).
  dirtyBoosts: null,
  // the rest of the Calcdex's edits, each of which createSmogonPokemon() prefers to the battle's own
  // value: a status set by hand would burn every past hit, an edited move's power or type rewrite it
  dirtyStatus: null,
  dirtyBaseStats: null,
  dirtyTeraType: null,
  dirtyTypes: [],
  moveOverrides: {},
  ...(neutralizeUnconfirmedAbility ? { ability: NoAbility } : null),
  // an unrevealed item is modelled as an inert one, not as none (see HackmonsPlaceholderItem)
  ...(placeholderItemAtEvent(pokemon, snapshot) ? { item: placeholderItemAtEvent(pokemon, snapshot) } : null),
  ...(modifierOverride?.item ? { item: modifierOverride.item } : null),
  ...(modifierOverride?.ability ? { ability: modifierOverride.ability } : null),
});

function resolveEventRelation(
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
): EventRelation {
  const attackerMatch = findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId);
  const defenderMatch = findPokemonByLogName(state, event.defenderName, event.defenderKey, event.defenderId);

  if (attackerMatch?.pokemon?.calcdexId === candidatePokemon.calcdexId) {
    return 'attacker';
  }

  if (defenderMatch?.pokemon?.calcdexId === candidatePokemon.calcdexId) {
    return 'defender';
  }

  return null;
}

// the other side of the hit had transformed into the candidate (the parser keeps no other transformed
// hit), so its non-HP stats, species and ability were the candidate's: both calc sides read the spread
const eventCopiesCandidate = (
  event: HackmonsInferenceEvent,
  relation: EventRelation,
): boolean => (
  relation === 'attacker'
    ? !!event.attackerId && event.defenderSnapshot?.transformedInto === event.attackerId
    : relation === 'defender'
      ? !!event.defenderId && event.attackerSnapshot?.transformedInto === event.defenderId
      : false
);

// Showdown only logs `-hitcount` for a multi-hit move whose `smartTarget` isn't a boolean, so a
// smart-targeting multi-hit move (Dragon Darts) lands twice with NO hit count in the log -- falling
// back to 1 there would hand the calc a single-hit move to explain two hits' worth of observed
// damage. The `-damage` lines actually counted for this move use are the reliable fallback.
const resolveEventHitCount = (event: HackmonsInferenceEvent): number => (
  event.hits || event.hitDamages?.length || 1
);

// crits are per HIT, but `event.crit` is only "at least one hit crit" -- handing that straight to the
// calc as `alwaysCriticalHits` models a single critting hit of Triple Axel as all three critting
const resolveEventCritMask = (
  event: HackmonsInferenceEvent,
  hits: number,
): boolean[] => {
  if (!event.crit) {
    return Array.from({ length: hits }, () => false);
  }

  // synthetic events (the offline fixture harnesses) carry only the aggregate flag, so the whole
  // move stays crit for them, exactly as it did before per-hit crits were parsed
  if (!event.critHits?.length) {
    return Array.from({ length: hits }, () => true);
  }

  return Array.from({ length: hits }, (_, index) => !!event.critHits[index]);
};

const resolveEventMoveName = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  attacker?: CalcdexPokemon,
): MoveName => {
  const dex = getGenDexForFormat(state.format);
  const loggedMove = dex?.moves.get(formatId(event.moveName) as never);

  if (!event.attackerDynamaxed || !loggedMove?.isMax) {
    return event.moveName;
  }

  const pokemon = attacker || findPokemonByLogName(
    state,
    event.attackerName,
    event.attackerKey,
    event.attackerId,
  )?.pokemon;

  return pokemon?.moves?.find((moveName) => {
    const move = dex?.moves.get(formatId(moveName) as never);

    return !!move?.maxMove
      && !move.isMax
      && getMaxMove(moveName, {
        speciesForme: pokemon.speciesForme,
        ability: pokemon.dirtyAbility || pokemon.ability,
      }) === event.moveName;
  }) || event.moveName;
};

const getMoveData = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  attacker?: CalcdexPokemon,
) => getGenDexForFormat(state.format)?.moves.get(formatId(resolveEventMoveName(state, event, attacker)) as never) as {
  category?: Showdown.MoveCategory;
  priority?: number;
  type?: Showdown.TypeName;
  overrideOffensiveStat?: Showdown.StatNameNoHp;
  overrideDefensiveStat?: Showdown.StatNameNoHp;
  overrideOffensivePokemon?: 'source' | 'target';
  overrideDefensivePokemon?: 'source' | 'target';
};

// STAB scope (Adaptability, Group 3): whether this event's move shares a type with the candidate's
// own known/snapshotted types at the time of the event (mirrors evaluateCandidateEvent()'s own
// applyEventPokemonSnapshot() call for type-change handling, e.g. Protean)
const isEventStabMove = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
): boolean => {
  const moveType = getMoveData(state, event)?.type;

  if (!moveType) {
    return false;
  }

  const types = applyEventPokemonSnapshot(state.format, candidatePokemon, event.attackerSnapshot)?.types;

  return !!types?.includes(moveType);
};

// T4 (effectiveness contradiction, Group 4's signature): the multiplier a NATURAL attacking type
// would produce against a (possibly dual-type) defender, read straight off @smogon/calc's own type
// chart -- never reimplemented by hand, same policy as every damage multiplier in this file
const typeEffectivenessMultiplier = (
  dex: ReturnType<typeof getGenDexForFormat>,
  attackingType: Showdown.TypeName,
  defendingTypes: Showdown.TypeName[],
): number => (defendingTypes || []).reduce((multiplier, defendingType) => {
  const value = dex?.types?.get(formatId(attackingType) as never)?.effectiveness?.[defendingType];

  return multiplier * (typeof value === 'number' ? value : 1);
}, 1);

const effectivenessFromMultiplier = (
  multiplier: number,
): HackmonsInferenceEvent['effectiveness'] => {
  if (!multiplier) {
    return 'immune';
  }

  if (multiplier > 1) {
    return 'super';
  }

  if (multiplier < 1) {
    return 'resisted';
  }

  return 'neutral';
};

// the -ate abilities leave these alone even when they resolve to Normal (sim data/abilities.ts
// `noModifyType`), and Normalize additionally skips Hidden Power & Struggle. Both also skip Tera Blast
// while its user is terastallized.
const AteExcludedMoveIds = new Set([
  'judgment', 'multiattack', 'naturalgift', 'revelationdance', 'technoblast', 'terrainpulse', 'weatherball',
]);
const NormalizeExcludedMoveIds = new Set([...AteExcludedMoveIds, 'hiddenpower', 'struggle']);

// moves whose type comes from something the log never shows for an opponent (a held Plate/Memory/Drive
// or berry, Hidden Power's IVs), so their natural type -- and their effectiveness line -- is unknowable
// unless it could be resolved from a known item
const HiddenTypeMoveIds = new Set(['hiddenpower', 'judgment', 'multiattack', 'naturalgift', 'technoblast']);

interface EventTypeContext {
  moveId: string;
  naturalType: Showdown.TypeName;
  attackerTerastallized: boolean;
  defenderTypes: Showdown.TypeName[];
  strongWinds: boolean;
}

// everything this event's effectiveness line depends on, as of the event -- or null when part of it
// can't be known. "Natural" = without any type-change ability the log hasn't confirmed, which is
// exactly what the line is being tested against.
const resolveEventTypeContext = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  context: DamageEventContext,
): EventTypeContext | null => {
  const attacker = applyEventPokemonSnapshot(state.format, context?.attackerMatch?.pokemon, event.attackerSnapshot);
  const defender = applyEventPokemonSnapshot(state.format, context?.defenderMatch?.pokemon, event.defenderSnapshot);
  const moveName = context?.moveName || event.moveName;
  const moveId = formatId(moveName);
  const dexType = getGenDexForFormat(state.format)?.moves.get(moveId as never)?.type as Showdown.TypeName;

  // Tera Shell forced this line "not very effective" whatever the move's type, and Tar Shot shifts a Fire
  // line a step up, so neither says anything about the move's type
  if (!attacker || !defender?.types?.length || !dexType || event.defenderSnapshot?.teraShell
    || event.defenderSnapshot?.tarShot) {
    return null;
  }

  const dynamicType = getDynamicMoveType({
    ...attacker,
    ability: event.attackerSnapshot?.abilityConfirmed
      ? (event.attackerSnapshot.revealedAbility as AbilityName) || attacker.ability
      : null,
    dirtyAbility: null,
    dirtyItem: null,
  }, moveName, { format: state.format, field: context.eventField });

  if (!dynamicType && HiddenTypeMoveIds.has(moveId)) {
    return null;
  }

  return {
    moveId,
    naturalType: dynamicType || dexType,
    attackerTerastallized: !!attacker.terastallized,
    defenderTypes: defender.terastallized && defender.teraType && defender.teraType !== 'Stellar'
      ? [defender.teraType]
      : defender.types,
    strongWinds: context.eventField?.weather === 'Strong Winds',
  };
};

// the effectiveness line the sim would log for `moveType` (sim battle-actions.ts modifyDamage()).
// Immunity is a separate runImmunity() check and never part of the line, and an event only exists for
// a hit that landed -- so whatever let it through (Gravity, Smack Down, Iron Ball, Thousand Arrows,
// Scrappy, Foresight, Ring Target) an immune type counts as neutral here
const expectedEffectiveness = (
  state: CalcdexBattleState,
  typeContext: EventTypeContext,
  moveType: Showdown.TypeName,
): HackmonsInferenceEvent['effectiveness'] => {
  const dex = getGenDexForFormat(state.format);
  const { moveId, defenderTypes, strongWinds } = typeContext;

  const multiplier = defenderTypes.reduce((total, defenderType) => {
    let value = typeEffectivenessMultiplier(dex, moveType, [defenderType]) || 1;

    if (moveId === 'freezedry' && defenderType === 'Water') {
      value = 2;
    }

    if (moveId === 'flyingpress') {
      value *= typeEffectivenessMultiplier(dex, 'Flying', [defenderType]) || 1;
    }

    // Delta Stream's strong winds cancel only the Flying part's weakness
    if (strongWinds && defenderType === 'Flying' && value > 1) {
      value = 1;
    }

    return total * value;
  }, 1);

  return effectivenessFromMultiplier(multiplier);
};

// the move's type under a hypothesized -ate ability (`changedType`) or Normalize, following the sim's
// own onModifyType conditions for each
const typeUnderAbility = (
  typeContext: EventTypeContext,
  changedType: Showdown.TypeName,
  normalize: boolean,
): Showdown.TypeName => {
  const { moveId, naturalType, attackerTerastallized } = typeContext;

  if (moveId === 'terablast' && attackerTerastallized) {
    return naturalType;
  }

  if (normalize) {
    return NormalizeExcludedMoveIds.has(moveId) ? naturalType : 'Normal';
  }

  return naturalType === 'Normal' && !AteExcludedMoveIds.has(moveId) ? changedType : naturalType;
};

// whether this event's logged effectiveness line is impossible for the move's NATURAL type against
// the defender at the time -- direct evidence a type-changing ability (Pixilate, Normalize, ...) is in
// play, independent of whether the damage magnitude alone would've read as an outlier (Case D: "the
// effectiveness line is independent, near-conclusive evidence the damage math alone can't provide")
const eventEffectivenessContradicts = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  context: DamageEventContext,
): boolean => {
  if (!event?.effectiveness || context?.relation !== 'attacker') {
    return false;
  }

  const typeContext = resolveEventTypeContext(state, event, context);

  return !!typeContext && expectedEffectiveness(state, typeContext, typeContext.naturalType) !== event.effectiveness;
};

// Showdown's client Dex (what getGenDexForFormat() wraps live) has no override* fields at all, so
// Body Press read as Atk, Foul Play as the user's own Atk and Psyshock as SpD -- wrong search stats
// and, through relevantStats, a roll cache keyed on a stat the calc never reads. @smogon/calc's own
// Move carries them (the same lookup determineMoveTargets() does for the calc itself)
const calcMoveOverrides = new Map<string, Pick<SmogonMove, 'overrideOffensiveStat' | 'overrideDefensiveStat' | 'overrideOffensivePokemon' | 'overrideDefensivePokemon'>>();

const lookupCalcMoveOverrides = (
  format: string,
  moveName: MoveName,
) => {
  const gen = detectGenFromFormat(format);
  const key = `${gen}:${moveName}`;

  if (!calcMoveOverrides.has(key)) {
    const move = gen ? new SmogonMove(gen, moveName) : null;

    calcMoveOverrides.set(key, {
      overrideOffensiveStat: move?.overrideOffensiveStat,
      overrideDefensiveStat: move?.overrideDefensiveStat,
      overrideOffensivePokemon: move?.overrideOffensivePokemon,
      overrideDefensivePokemon: move?.overrideDefensivePokemon,
    });
  }

  return calcMoveOverrides.get(key);
};

const getMoveInfluence = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
): {
  category?: Showdown.MoveCategory;
  offensiveStat?: Showdown.StatNameNoHp;
  defensiveStat?: Showdown.StatNameNoHp;
  // every stat the calc may read on each side (a dynamic-category move reads whichever is higher)
  offensiveStats: Showdown.StatNameNoHp[];
  defensiveStats: Showdown.StatNameNoHp[];
  offensivePokemon: 'source' | 'target';
  defensivePokemon: 'source' | 'target';
  dependsOnSpeed: boolean;
} => {
  const move = getMoveData(state, event);
  const overrides = move?.category ? lookupCalcMoveOverrides(state.format, event.moveName as MoveName) : null;
  const category = move?.category;
  const physical = category === 'Physical';
  const offensiveStat = overrides?.overrideOffensiveStat || (category === 'Special' ? 'spa' : physical ? 'atk' : null);
  let defensiveStat: Showdown.StatNameNoHp = overrides?.overrideDefensiveStat || (physical ? 'def' : category === 'Special' ? 'spd' : null);

  // Wonder Room swaps both mons' raw Def and SpD (checkRawStatChanges), so a physical hit reads the
  // defender's real SpD; Body Press's attacking Def is compensated by the calc and stays Def
  if (event.field?.isWonderRoom && (defensiveStat === 'def' || defensiveStat === 'spd')) {
    defensiveStat = defensiveStat === 'def' ? 'spd' : 'def';
  }

  // Photon Geyser & co. go physical when the attacker's Atk beats its SpA (Shell Side Arm also weighs
  // the target's Def against its SpD); Tera Blast/Starstorm only once the attacker terastallized
  const moveId = formatId(event.moveName);
  const dynamicCategory = ['photongeyser', 'lightthatburnsthesky', 'shellsidearm'].includes(moveId)
    || (['terablast', 'terastarstorm'].includes(moveId) && !!event.attackerSnapshot?.terastallized);

  return {
    category,
    offensiveStat,
    defensiveStat,
    offensiveStats: dynamicCategory ? ['atk', 'spa'] : offensiveStat ? [offensiveStat] : [],
    defensiveStats: dynamicCategory ? ['def', 'spd'] : defensiveStat ? [defensiveStat] : [],
    offensivePokemon: overrides?.overrideOffensivePokemon || 'source',
    defensivePokemon: overrides?.overrideDefensivePokemon || 'target',
    dependsOnSpeed: SpeedDependentMoves.has(moveId),
  };
};

// the turn order in which @smogon/calc doubles each move it doubles on its own (gen789.js
// calculateBasePowerSMSSSV): Payback when moving last, Bolt Beak/Fishious Rend when moving first
const CalcTurnOrderDoubles: Record<string, 'first' | 'last'> = {
  payback: 'last',
  boltbeak: 'first',
  fishiousrend: 'first',
};

// copies of the calc's attacker & defender whose raw Speeds (1 vs 9999, capped at 10000 by the calc)
// stay ordered through any boost/item/ability/Tailwind/paralysis multiplier the calc applies
const forceCalcTurnOrder = <T extends { clone: () => T; rawStats: { spe: number; }; }>(
  attacker: T,
  defender: T,
  attackerFirst: boolean,
): [T, T] => {
  const fastAttacker = attacker.clone();
  const fastDefender = defender.clone();

  fastAttacker.rawStats.spe = attackerFirst ? 9999 : 1;
  fastDefender.rawStats.spe = attackerFirst ? 1 : 9999;

  return [fastAttacker, fastDefender];
};

const eventDamageCensored = (
  event: HackmonsInferenceEvent,
): boolean => event.endHp === 0 || !!event.survivalCapped;

// the damage rolls for an event are a pure function of the candidate's stats that actually feed the calc
// (everything else -- the non-candidate Pokemon, boosts, status, field, crit, hits -- is fixed for a given
// event context), so they're cached under this key across the coordinate search and across syncs
const eventRollKey = (
  context: DamageEventContext,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
  modifierOverride?: ModifierOverride,
): string => `${context.id}:${context.relation}:${modifierOverride?.id || 'none'}:${context.relevantStats
  .map((stat) => candidateSpreadStats?.[stat] ?? '')
  .join(',')}`;

// everything besides the rolls that an event's score depends on (see the tail of evaluateCandidateEvent())
const eventObservationKey = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
): string => [
  normalizeObservedDamage(state, event.damage || 0, event.maxHp),
  event.crit ? 1 : 0,
  eventDamageCensored(event) ? 1 : 0,
  // the percent-HP path quantizes the rolls against the candidate's HP from the event's start HP
  event.maxHp === 100 ? `${event.startHp ?? 0}/${candidateSpreadStats?.hp ?? ''}` : '',
].join(':');

interface EventCalcBase {
  // the candidate's side of the event, everything but its spread-dependent fields
  candidate: CalcdexPokemon;
  // the other participant, complete with its event-time HP and faint count
  other: CalcdexPokemon;
  field: ReturnType<typeof createSmogonField>;
  // the other participant's calc object, built on the first roll miss (see evaluateCandidateEvent())
  smogonOther?: ReturnType<typeof createSmogonPokemon>;
}

const EventCalcBaseMemo = new WeakMap<CalcdexBattleState, Map<string, EventCalcBase>>();

// Smack Down (Thousand Arrows') or Ingrain grounded the defender, so a Ground move hits its other type as
// the sim does -- the calc only lifts the Flying immunity itself for Gravity, Iron Ball & Thousand
// Arrows. Its calc copy drops Flying (a pure Flying mon is left Normal, which Ground hits neutrally) and
// Levitate, whose only damage effect is that same immunity
const applyEventGrounding = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  context: DamageEventContext,
  defender: CalcdexPokemon,
): CalcdexPokemon => {
  const moveId = formatId(context.moveName);
  const moveType = getGenDexForFormat(state.format)?.moves.get(moveId as never)?.type;

  if (!event.defenderSnapshot?.grounded || moveType !== 'Ground' || moveId === 'thousandarrows') {
    return defender;
  }

  const types = (defender.types || []).filter((type) => type !== 'Flying');
  const levitating = ['levitate', 'eelevate'].includes(formatId(defender.ability));

  return {
    ...defender,
    types: types.length ? types : ['Normal'] as Showdown.TypeName[],
    ...(levitating ? { ability: NoAbility } : null),
  };
};

// everything in an event's calc that doesn't depend on the candidate spread being tried: identical for
// every candidate (and pass, and centring step) the search throws at the context, so built once per sync.
// Keyed by the context id -- the same signature that guarantees the cached rolls -- and the hypothesis.
const eventCalcBase = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
  context: DamageEventContext,
  modifierOverride?: ModifierOverride,
): EventCalcBase => {
  let memo = EventCalcBaseMemo.get(state);

  if (!memo) {
    memo = new Map();
    EventCalcBaseMemo.set(state, memo);
  }

  const key = `${context.id}:${context.relation}:${modifierOverride?.id || 'none'}`;
  const cached = memo.get(key);

  if (cached) {
    return cached;
  }

  const {
    attackerMatch,
    defenderMatch,
    relation,
    eventField,
  } = context;

  const attackerPlayer = state[attackerMatch.playerKey];
  const defenderPlayer = state[defenderMatch.playerKey];
  const candidateSnapshot = relation === 'attacker' ? event.attackerSnapshot : event.defenderSnapshot;
  const candidateAtEvent = applyInferencePokemonAssumptions(applyEventPokemonSnapshot(
    state.format,
    candidatePokemon,
    candidateSnapshot,
  ), candidateSnapshot, !candidateSnapshot?.abilityConfirmed, modifierOverride);
  // a copier keeps its own HP, level, item & status; the stats it copied are set per spread
  // (evaluateCandidateEvent()), and an ability revealed since its Transform overrides the candidate's
  const asOther = (pokemon: CalcdexPokemon): CalcdexPokemon => (context.copied ? {
    ...pokemon,
    speciesForme: candidatePokemon.speciesForme,
    baseStats: { ...candidatePokemon.baseStats, hp: pokemon.baseStats?.hp },
    dirtyBaseStats: null,
    ability: candidateAtEvent.ability,
    dirtyAbility: null,
    abilityToggled: candidateAtEvent.abilityToggled,
  } : pokemon);
  const attackerSide: CalcdexPokemon = relation === 'attacker' ? {
    ...candidateAtEvent,
    boosts: cloneBoostSnapshot(event.attackerBoosts),
    status: event.attackerStatus ?? candidatePokemon.status,
    // Rage Fist's base power depends on how many times the attacker has been hit prior to this
    // move; the live/candidate hitCounter reflects the current battle state, not this historical
    // event, so it must come from the event itself
    hitCounter: event.attackerHitCounter || 0,
    // same idea for Fury Cutter/Rollout's consecutive-use power scaling & Rollout's Defense Curl combo
    moveRepeatCount: event.attackerMoveRepeatCount || 0,
    defenseCurled: !!event.attackerDefenseCurled,
    useMax: !!event.attackerDynamaxed,
  } : applyInferencePokemonAssumptions(applyEventPokemonSnapshot(state.format, asOther({
    ...attackerMatch.pokemon,
    boosts: cloneBoostSnapshot(event.attackerBoosts),
    status: event.attackerStatus ?? attackerMatch.pokemon.status,
    hitCounter: event.attackerHitCounter || 0,
    moveRepeatCount: event.attackerMoveRepeatCount || 0,
    defenseCurled: !!event.attackerDefenseCurled,
    useMax: !!event.attackerDynamaxed,
  }), event.attackerSnapshot), event.attackerSnapshot);
  const defenderSide: CalcdexPokemon = relation === 'defender' ? {
    ...candidateAtEvent,
    boosts: cloneBoostSnapshot(event.defenderBoosts),
    status: event.defenderStatus ?? candidatePokemon.status,
  } : applyInferencePokemonAssumptions(applyEventPokemonSnapshot(state.format, asOther({
    ...defenderMatch.pokemon,
    boosts: cloneBoostSnapshot(event.defenderBoosts),
    status: event.defenderStatus ?? defenderMatch.pokemon.status,
  }), event.defenderSnapshot), event.defenderSnapshot);

  // the defender's HP was previously left at whatever it is RIGHT NOW, several turns after this
  // event -- wrong for anything that reads it (Multiscale, Crush Grip, Super Fang), and the reason
  // the persistent roll cache never survived a turn: the live value is part of the context
  // signature, so every past event re-keyed (and re-calculated) on every sync
  // The calc also activates Analytic by comparing Speed, which need not reflect the logged order.
  // Omit the inactive ability so Speed stays available for moves that use it to calculate power.
  const attackerAbilityId = formatId(attackerSide.ability);
  const inactiveAnalytic = attackerAbilityId === 'analytic' && !event.attackerMovedLast;
  const attackerWithFaints = applyEventFaintCount({
    ...attackerSide,
    ...(event.attackerSnapshot?.embargoed ? { item: '' as ItemName } : null),
    ...(inactiveAnalytic || gasSuppressesAbility(event.field, event.attackerId, attackerSide, event.attackerSnapshot)
      ? { ability: NoAbility }
      : null),
    ...(attackerAbilityId === 'analytic' ? { abilityToggled: !!event.attackerMovedLast } : null),
    ...(attackerAbilityId === 'stakeout' ? { abilityToggled: !!event.defenderSwitchedIn } : null),
  }, event.attackerFaintCount);
  const defenderWithFaints = applyEventGrounding(
    state,
    event,
    context,
    applyEventFaintCount({
      ...defenderSide,
      ...(event.defenderSnapshot?.embargoed ? { item: '' as ItemName } : null),
      ...(gasSuppressesAbility(event.field, event.defenderId, defenderSide, event.defenderSnapshot) ? { ability: NoAbility } : null),
    }, event.defenderFaintCount),
  );
  const allPlayers = ['p1', 'p2', 'p3', 'p4']
    .filter((k: CalcdexPlayerKey) => state[k]?.active)
    .map((k: CalcdexPlayerKey) => state[k]);

  const field = createSmogonField(
    state.format,
    state.gameType,
    eventField,
    applyEventPlayerSide(attackerPlayer, event.attackerSide),
    applyEventPlayerSide(defenderPlayer, event.defenderSide),
    allPlayers,
  );

  // the hit landed, so a Normal/Fighting move that hit a Ghost had its immunity lifted (Scrappy,
  // Mind's Eye, Foresight, Odor Sleuth) -- which is exactly, and only, what the calc's isForesight
  // does. (calculate() clones the field, so sharing this one across calls is safe.)
  field.defenderSide.isForesight = true;

  const built: EventCalcBase = relation === 'attacker'
    ? { candidate: attackerWithFaints, other: applyEventHp(defenderWithFaints, event.startHp, event.maxHp), field }
    : { candidate: defenderWithFaints, other: applyEventHp(attackerWithFaints, event.attackerStartHp, event.attackerMaxHp), field };

  memo.set(key, built);

  return built;
};

const evaluateCandidateEvent = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
  nature: Showdown.PokemonNature,
  ivs: Showdown.StatsTable,
  evs: Showdown.StatsTable,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
  context: DamageEventContext,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
): HackmonsDamageMatch => {
  if (event.eventType === 'speed') {
    return null;
  }

  const normalizedObservedDamage = normalizeObservedDamage(state, event.damage || 0, event.maxHp);

  const emptyMatch = (error: string): HackmonsDamageMatch => ({
    eventId: event.id,
    turn: event.turn,
    moveName: event.moveName,
    observedDamage: normalizedObservedDamage,
    maxHp: event.maxHp,
    logLikelihood: ErrorEventLogLikelihood,
    error,
  });

  const {
    dex,
    attackerMatch,
    defenderMatch,
    relation,
    eventField,
  } = context;

  if (!dex) {
    return emptyMatch('missing dex');
  }

  if (!attackerMatch?.pokemon) {
    return emptyMatch(`attacker lookup failed ${event.attackerKey || '?'}:${event.attackerName || '(unknown)'}`);
  }

  if (!defenderMatch?.pokemon) {
    return emptyMatch(`defender lookup failed ${event.defenderKey || '?'}:${event.defenderName || '(unknown)'}`);
  }

  if (!relation) {
    return emptyMatch('candidate relation failed');
  }

  const rollKey = eventRollKey(context, candidateSpreadStats, modifierOverride);

  const cachedRolls = rollCache?.get(rollKey);
  let rolls = cachedRolls?.rolls;
  let rawRolls = cachedRolls?.rawRolls;

  if (cachedRolls && rolls?.length) {
    touchRollEntry(rollCache, rollKey, cachedRolls);
  }

  if (!rolls?.length) {
    const base = eventCalcBase(state, event, candidatePokemon, context, modifierOverride);
    const candidateSnapshot = relation === 'attacker' ? event.attackerSnapshot : event.defenderSnapshot;
    const otherSnapshot = relation === 'attacker' ? event.defenderSnapshot : event.attackerSnapshot;
    const borrowedCandidateSpeed = context.influence.dependsOnSpeed && !!candidateSnapshot?.speedSource;
    const borrowedOtherSpeed = context.influence.dependsOnSpeed && !!otherSnapshot?.speedSource;
    const otherSpread = (borrowedCandidateSpeed || borrowedOtherSpeed) ? (
      base.other.serverStats || base.other.spreadStats || calcPokemonSpreadStats(state.format, base.other)
    ) : null;
    // the one part that changes between candidates: their spread (and the HP it scales to)
    const candidateWithEventHp = applyEventHp(
      {
        ...base.candidate,
        nature,
        ivs,
        evs,
        spreadStats: borrowedCandidateSpeed ? { ...candidateSpreadStats, spe: otherSpread.spe } : candidateSpreadStats,
      },
      relation === 'attacker' ? event.attackerStartHp : event.startHp,
      relation === 'attacker' ? event.attackerMaxHp : event.maxHp,
    );
    // a copier's non-HP stats are this spread's. All six go in: the calc recomputes EVERY stat from the
    // species when rawStats lacks one, which would silently drop the copied ones
    const other: CalcdexPokemon = context.copied ? {
      ...base.other,
      spreadStats: {
        hp: base.other.spreadStats?.hp || base.other.maxhp,
        ...Object.fromEntries(StatNames
          .filter((stat) => stat !== 'hp' && typeof candidateSpreadStats?.[stat] === 'number')
          .map((stat) => [stat, candidateSpreadStats[stat]])),
      } as Showdown.StatsTable,
    } : borrowedOtherSpeed ? {
      ...base.other,
      spreadStats: { ...otherSpread, spe: candidateSpreadStats.spe },
    } : base.other;
    const attackerWithEventHp = relation === 'attacker' ? candidateWithEventHp : other;
    const defenderWithEventHp = relation === 'defender' ? candidateWithEventHp : other;
    const defenderCandidate = defenderWithEventHp;
    const { field } = base;

    try {
      // the other participant's calc object only reads its opponent's ability/species (Ruin
      // cancellation), which the base candidate shares with every spread -- so it's built once, unless
      // its stats are the spread's own
      const otherSmogon = () => {
        if (context.copied || borrowedOtherSpeed) {
          return createSmogonPokemon(state.format, state.gameType, other, relation === 'attacker' ? null : context.moveName, base.candidate);
        }

        if (base.smogonOther === undefined) {
          base.smogonOther = relation === 'attacker'
            ? createSmogonPokemon(state.format, state.gameType, base.other, null, base.candidate)
            : createSmogonPokemon(state.format, state.gameType, base.other, context.moveName, base.candidate);
        }

        return base.smogonOther;
      };

      const attacker = relation === 'attacker'
        ? createSmogonPokemon(
          state.format,
          state.gameType,
          attackerWithEventHp,
          context.moveName,
          defenderWithEventHp,
        )
        : otherSmogon();

      if (!attacker) {
        return emptyMatch(`invalid attacker ${attackerMatch.pokemon.speciesForme || event.attackerName}`);
      }

      const smogonDefender = relation === 'defender'
        ? createSmogonPokemon(
          state.format,
          state.gameType,
          defenderWithEventHp,
          null,
          attackerWithEventHp,
        )
        : otherSmogon();

      if (!smogonDefender) {
        return emptyMatch(`invalid defender ${defenderCandidate.speciesForme || event.defenderName}`);
      }

      // pass the observed crit through the attacker's moveOverrides so it's baked into the SmogonMove's
      // construction options: createSmogonMove() overrides move.clone() to rebuild from those options,
      // and @smogon/calc's (patched) calculate() clones the move before the damage calc -- so a
      // post-construction `move.isCrit = ...` mutation is silently dropped by the clone (unlike `hits`,
      // which the custom clone explicitly carries over)
      const eventMoveId = formatId(context.moveName);
      const dexBasePower = dex.moves.get(eventMoveId as never)?.basePower;
      const calcTurnOrder = typeof event.powerDoubled === 'boolean'
        ? CalcTurnOrderDoubles[eventMoveId]
        : null;
      // the calc can't double Avalanche/Revenge/Assurance/Pursuit on the turn's history at all, so the
      // logged power goes in as the move's base power (its own modifiers still apply on top)
      const loggedBasePower = typeof event.powerDoubled === 'boolean' && !calcTurnOrder && dexBasePower
        ? dexBasePower * (event.powerDoubled ? 2 : 1)
        : null;

      const createEventMove = (isCrit: boolean) => {
        const moveResult = createSmogonMove(
          state.format,
          {
            ...attackerWithEventHp,
            moveOverrides: {
              ...attackerWithEventHp.moveOverrides,
              [context.moveName]: {
                ...attackerWithEventHp.moveOverrides?.[context.moveName],
                // Max moves can be selected as ordinary Hackmons Cup moves. Their dex BP is a display
                // placeholder, while maxMove.basePower carries the actual raw-move value (1); only a
                // logged Dynamax state upgrades an underlying move to its normal Max BP calculation.
                basePower: !event.attackerDynamaxed
                  && dex.moves.get(formatId(context.moveName) as never)?.isMax
                  ? 1
                  : loggedBasePower ?? attackerWithEventHp.moveOverrides?.[context.moveName]?.basePower,
                alwaysCriticalHits: isCrit,
              },
            },
          },
          context.moveName,
          defenderWithEventHp,
          eventField,
        );

        if (!moveResult?.[0]) {
          return null;
        }

        // Parental Bond (a hypothesis for the candidate, or the known ability of the other side's mon):
        // @smogon/calc computes the 100%+25% split ONLY at its own `move.hits === 1` check -- forcing
        // the REAL observed hit count (2, from the `-hitcount` line this ability itself causes) would
        // disable that and calc 2 full-power hits, ~60% high, which reads as a too-low outlier and
        // proposes a defensive class for the inferred defender
        if (!(attacker.hasAbility('Parental Bond' as AbilityName) && moveResult[0].hits === 1)) {
          moveResult[0].hits = resolveEventHitCount(event);
        }

        return moveResult;
      };

      const critMask = resolveEventCritMask(event, resolveEventHitCount(event));
      const anyCrit = critMask.some(Boolean);
      const partialCrit = anyCrit && !critMask.every(Boolean);
      const moveResult = createEventMove(anyCrit);

      if (!moveResult) {
        return emptyMatch(`invalid move ${event.moveName}`);
      }

      const [move, moveDefaults] = moveResult;

      const mods: ShowdexCalcMods = {
        // Triple Axel & Triple Kick's base power escalates per hit (20/40/60), which @smogon/calc
        // models ONLY through this mod -- left out, all 3 hits calc at the dex BP of 20 for roughly
        // half the real damage, and every landed Triple Axel reads as an unreachable "too-high" outlier
        hitBasePowers: moveDefaults?.hitBasePowers?.length ? moveDefaults.hitBasePowers : null,
        isCharged: !!event.attackerSnapshot?.charged,
        excludeHazardsDamage: true,
        excludeEotDamage: true,
      };

      // Payback/Bolt Beak/Fishious Rend: the calc doubles these itself, deciding who moved first by
      // comparing final Speeds (`attacker.stats.spe > defender.stats.spe`, recomputed from rawStats).
      // Speed feeds nothing else in these moves' damage, so calc-only copies with an extreme raw Speed
      // pin that decision to the logged order and leave every other modifier to the calc
      const [calcAttacker, calcDefender] = calcTurnOrder
        ? forceCalcTurnOrder(attacker, smogonDefender, event.powerDoubled === (calcTurnOrder === 'first'))
        : [attacker, smogonDefender];

      const result = calculate(dex, calcAttacker, calcDefender, move, field, mods);
      const plainMove = partialCrit ? createEventMove(false)?.[0] : null;
      const critDistributions = plainMove ? extractHitDistributions(result) : [];
      const plainDistributions = plainMove
        ? extractHitDistributions(calculate(dex, calcAttacker, calcDefender, plainMove, field, mods))
        : [];

      // a multi-hit move that crit on only some of its hits: each hit's rolls come from the calc that
      // matches that hit, then the per-hit distributions convolve into the move's total as usual
      // a Parental Bond hit whose parent KO'd landed once: only the parent's rolls happened, not the
      // child's 25% on top. Only on a KO -- a single hit that didn't KO is evidence AGAINST Parental Bond
      // (a hypothesis of it), and modelling it as the parent alone would hide that
      const parentalBondParentOnly = attacker.hasAbility('Parental Bond' as AbilityName)
        && move.hits === 1
        && resolveEventHitCount(event) === 1
        && eventDamageCensored(event)
        && extractHitDistributions(result).length === 2;
      const calcRolls = parentalBondParentOnly
        ? extractHitDistributions(result)[0]
        : critDistributions.length === critMask.length
          && plainDistributions.length === critMask.length
          ? combineDamageDistributions(critMask.map((crit, index) => (
            crit ? critDistributions[index] : plainDistributions[index]
          )))
          : extractDamageRolls(result);

      // @smogon/calc has no Tar Shot: it's one more step of effectiveness against Fire (sim data/moves.ts)
      const calculatedRolls = event.defenderSnapshot?.tarShot && (result.move?.type || move.type) === 'Fire'
        ? calcRolls.map((roll) => roll * 2)
        : calcRolls;

      if (event.maxHp === 100) {
        rolls = calculatedRolls;
        rawRolls = calculatedRolls;
      } else {
        rolls = convertRollsForObservedHp(
          state,
          calculatedRolls,
          event.maxHp,
          smogonDefender,
        );
      }
    } catch (error) {
      return emptyMatch((error as Error)?.message || `calc failed for ${event.moveName}`);
    }

    if (!rolls.length) {
      return emptyMatch(`empty rolls for ${event.moveName}`);
    }

    // bounded per mon by trimRollCache() once its search completes
    rollCache?.set(rollKey, { rolls, rawRolls });
  }

  const percentPmf = event.maxHp === 100
    && rawRolls?.length
    && typeof candidateSpreadStats.hp === 'number'
    && candidateSpreadStats.hp > 0
    ? observedDamagePmf(rawRolls, event.startHp ?? 0, candidateSpreadStats.hp)
    : undefined;
  const median = percentPmf?.length
    ? medianDamagePmf(percentPmf)
    : medianDamageRoll(rolls);
  const minRoll = percentPmf?.[0]?.value ?? Math.min(...rolls);
  const maxRoll = percentPmf?.at(-1)?.value ?? Math.max(...rolls);

  // a KO hit's observed damage is truncated at the defender's remaining HP -- the real roll was AT
  // LEAST the observation -- so score it one-sided (any candidate whose max roll covers the observed
  // HP loss fits perfectly) instead of dragging the search toward matching the truncated value exactly.
  // A hit held at 1 HP (Focus Sash, Sturdy, Endure, False Swipe) is truncated the same way.
  const ko = eventDamageCensored(event);

  // feasibility distance for scoreCandidate(): 0 whenever this spread can actually produce the
  // observation (in-range), and only positive when it's genuinely unreachable by this spread. This is
  // what lets the search prefer any spread that keeps every past observation possible over one that's
  // merely closest-to-median but infeasible for at least one event -- KO stays one-sided since the
  // truncated observation is only ever a lower bound on the real roll
  const rangeDistance = ko
    ? Math.max(0, normalizedObservedDamage - maxRoll)
    : Math.max(0, minRoll - normalizedObservedDamage, normalizedObservedDamage - maxRoll);
  const logLikelihood = damageEventLogLikelihood(
    rolls,
    normalizedObservedDamage,
    event.crit ? 0.25 : 1,
    ko,
    percentPmf,
  );

  return {
    eventId: event.id,
    turn: event.turn,
    moveName: event.moveName,
    observedDamage: normalizedObservedDamage,
    medianDamage: median,
    logLikelihood,
    distance: ko
      ? Math.max(0, normalizedObservedDamage - maxRoll)
      : Math.abs(median - normalizedObservedDamage),
    rangeDistance,
    maxHp: event.maxHp,
    crit: !!event.crit,
    ko: event.endHp === 0,
    censored: ko,
    attackerBoosts: cloneBoostSnapshot(event.attackerBoosts),
    defenderBoosts: cloneBoostSnapshot(event.defenderBoosts),
    attackerStatus: event.attackerStatus || '',
    defenderStatus: event.defenderStatus || '',
    rollRange: [minRoll, maxRoll],
  };
};

// `resolveSpeedEventContext()`'s `serverStats`/`spreadStats` are pre-item numbers -- when the OTHER mon in a
// speed comparison is the auth player's own (fully known, not hypothesized) Pokemon, its real item's
// speed effect must still be applied, or a real Choice Scarf/Iron Ball on OUR side reads as a false
// speed contradiction on the CANDIDATE and produces a wrong modifier hypothesis (e.g. "Likely: Scarf"
// on the opponent when the true explanation was our own known Scarf all along)
const KnownItemSpeedMultiplier: Record<string, number> = {
  choicescarf: 1.5,
  ironball: 0.5,
  ...PokemonSpeedReductionItems.reduce((output, item) => {
    output[formatId(item)] = 0.5;

    return output;
  }, {} as Record<string, number>),
};

const knownItemSpeedMultiplier = (
  item?: ItemName,
): number => KnownItemSpeedMultiplier[formatId(item)] || 1;

const activeSpeedItem = (
  item: ItemName,
  ability: string,
  field: HackmonsInferenceFieldSnapshot,
  snapshot: HackmonsInferencePokemonSnapshot,
  gen: number,
): ItemName => {
  if (itemSuppressed(field, snapshot)) {
    return '' as ItemName;
  }

  // Klutz leaves EV training items active, and Gen 4 Iron Ball still reduces Speed.
  if (formatId(ability) === 'klutz' && !PokemonSpeedReductionItems.includes(item) && !(gen === 4 && item === 'Iron Ball')) {
    return '' as ItemName;
  }

  return item;
};

const applyStatBoost = (
  stat: number,
  boost = 0,
): number => {
  if (!Number.isFinite(stat)) {
    return null;
  }

  if (boost > 0) {
    return Math.floor((stat * (2 + boost)) / 2);
  }

  if (boost < 0) {
    return Math.floor((stat * 2) / (2 - boost));
  }

  return stat;
};

// paralysis quarters Speed before gen 7, halves it from gen 7 on
const paralysisSpeedFactor = (gen?: number): number => (gen && gen < 7 ? 0.25 : 0.5);

const applySpeedModifiers = (
  speed: number,
  boosts?: Partial<Showdown.StatsTableNoHp>,
  status?: Showdown.PokemonStatus | '',
  multiplier?: number,
  gen?: number,
): number => {
  let modified = applyStatBoost(speed, boosts?.spe || 0);

  // the sim chains every onModifySpe multiplier and rounds once, half down (modify()); paralysis is
  // its own handler at priority -101, so it halves the RESULT -- not the other way round
  if (multiplier && multiplier !== 1) {
    modified = Math.ceil((modified * multiplier) - 0.5);
  }

  if (status === 'par') {
    modified = Math.floor(modified * paralysisSpeedFactor(gen));
  }

  return modified;
};

interface DamageEventContext {
  attackerMatch: ReturnType<typeof findPokemonByLogName>;
  defenderMatch: ReturnType<typeof findPokemonByLogName>;
  relation: EventRelation;
  /** The other side had transformed into the candidate: its stats are the spread's too. */
  copied: boolean;
  influence: ReturnType<typeof getMoveInfluence>;
  relevantStats: Showdown.StatName[];
  moveName: MoveName;
  eventField: CalcdexBattleField;
  signature: string;
  /** Short stand-in for `signature` (see `internContextId()`), safe to use as a cache key. */
  id: string;
  dex: ReturnType<typeof getGenDexForFormat>;
}

interface SpeedEventContext {
  relation: EventRelation;
  samePriority: boolean;
  swappedSpeeds: boolean;
  otherRawSpe: number;
  otherItemSpeedMultiplier: number;
  otherPokemon: CalcdexPokemon;
  otherAbilitySuppressed: boolean;
  // the candidate's own KNOWN Speed effects at the time: a revealed item it still held (Frisk, Trick,
  // Knock Off reveal a Scarf -- and pin the item slot, so no hypothesis would ever stand in for it)
  // and a revealed ability
  candidateItemSpeedMultiplier: number;
  candidateAtEvent: CalcdexPokemon | null;
  candidateAbilityConfirmed: boolean;
  candidateAbilitySuppressed: boolean;
  gen: number;
}

// `hpOverridden` mirrors applyEventHp()'s own guard: when the event carries this side's HP, the
// live hp/maxhp/dirtyHp never reach the calc, so keeping them here would only make the signature --
// and with it the roll cache key -- churn on every turn for no modelled difference
// A past event's calc never sees a participant's LIVE boosts (the event's own stages replace them),
// its live status once the event carries one, its move list (@smogon/calc never reads it; a Max move's
// base move is already `context.moveName`), or the dirty ability/item/boost overrides that
// applyInferencePokemonAssumptions() nulls -- and for the search candidate, the live nature/IVs/EVs
// that the spread being tried replaces. Hashing any of them only re-keys every past event (and throws
// away its cached rolls) whenever the live value moves -- a boost, a status, a newly revealed move, a
// chip click -- for calcs that come out identical.
const damagePokemonSignature = (
  pokemon?: CalcdexPokemon,
  hpOverridden?: boolean,
  faintCountOverridden?: boolean,
  statusOverridden?: boolean,
  spreadOverridden?: boolean,
  snapshotOverridden?: boolean,
): unknown[] => [
  pokemon?.calcdexId,
  pokemon?.source,
  pokemon?.speciesForme,
  // applyEventPokemonSnapshot() replaces these: a Transform or tera now no longer re-keys every past event
  snapshotOverridden ? null : pokemon?.transformedForme,
  pokemon?.baseStats,
  pokemon?.dirtyBaseStats,
  snapshotOverridden ? null : pokemon?.transformedBaseStats,
  pokemon?.level,
  snapshotOverridden ? null : pokemon?.transformedLevel,
  pokemon?.gender,
  snapshotOverridden ? null : pokemon?.types,
  snapshotOverridden ? null : pokemon?.dirtyTypes,
  snapshotOverridden ? null : pokemon?.terastallized,
  snapshotOverridden ? null : pokemon?.teraType,
  snapshotOverridden ? null : pokemon?.dirtyTeraType,
  pokemon?.ability,
  hpOverridden && PokemonSturdyAbilities.includes(pokemon?.ability) ? null : pokemon?.abilityToggled,
  pokemon?.item,
  pokemon?.prevItem,
  spreadOverridden ? null : pokemon?.nature,
  // moveOverrides & dirtyStatus are cleared (applyInferencePokemonAssumptions()); volatiles come from
  // the event's snapshot (applyEventPokemonSnapshot())
  null,
  spreadOverridden ? null : pokemon?.spreadStats,
  spreadOverridden ? null : pokemon?.ivs,
  spreadOverridden ? null : pokemon?.evs,
  hpOverridden ? null : pokemon?.hp,
  hpOverridden ? null : pokemon?.maxhp,
  hpOverridden ? null : pokemon?.dirtyHp,
  statusOverridden ? null : pokemon?.status,
  null,
  // toxicCounter (and saltcure below it in `volatiles`) only ever feed end-of-turn damage, which
  // ShowdexCalcMods excludes from every calc this file runs -- hashing a counter that ticks every
  // turn but can't move a roll only churns the cache key
  null,
  pokemon?.boostedStat,
  faintCountOverridden ? null : pokemon?.faintCounter,
  faintCountOverridden ? null : pokemon?.dirtyFaintCounter,
  pokemon?.useMax,
  null,
];

const damageContextSignature = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  context: Omit<DamageEventContext, 'signature' | 'id' | 'dex'>,
): string => {
  // exactly applyEventHp()'s guard, for each side
  const hpOverridden = (hp?: number, maxHp?: number): boolean => (
    typeof hp === 'number' && typeof maxHp === 'number' && !!maxHp
  );

  const playerSignature = (playerKey?: CalcdexPlayerKey, sideOverridden?: boolean): unknown => {
    const player = playerKey ? state[playerKey] : null;
    const selected = typeof player?.selectionIndex === 'number'
      ? player.pokemon?.[player.selectionIndex]
      : null;

    return [
      // the screens, Tailwind & Helping Hand come from the event, so only the rest of the side still
      // matters here (Friend Guard, Battery, the pledges, ... -- none of which are snapshotted yet)
      {
        ...(sideOverridden
          ? {
            ...player?.side,
            isReflect: null,
            isLightScreen: null,
            isAuroraVeil: null,
            isTailwind: null,
          }
          : player?.side),
        // applyEventPlayerSide() always sets these from the hit, never the live side
        isProtected: null,
        isHelpingHand: null,
        isSwitching: null,
        // applyEventPlayerSide() always resets these for an event calc
        spikes: null,
        isSR: null,
      },
      // createSmogonField() only reads the live selection for the Doubles-only Ruin toggles
      ...(state.gameType === 'Doubles'
        ? [player?.selectionIndex, player?.activeIndices, selected?.calcdexId, selected?.ability, selected?.dirtyAbility]
        : []),
    ];
  };

  // createSmogonField() reads nothing but the Ruin counters off the OTHER players' sides
  const ruinSignature = (playerKey?: CalcdexPlayerKey): unknown => {
    const side = (playerKey ? state[playerKey] : null)?.side;

    return [side?.ruinBeadsCount, side?.ruinSwordCount, side?.ruinTabletsCount, side?.ruinVesselCount];
  };

  return JSON.stringify([
    event.attackerSlot,
    event.attackerId,
    event.attackerKey,
    event.attackerName,
    event.defenderSlot,
    event.defenderId,
    event.defenderKey,
    event.defenderName,
    event.attackerStartHp,
    event.attackerMaxHp,
    event.startHp,
    event.maxHp,
    event.attackerSide,
    event.defenderSide,
    event.attackerFaintCount,
    event.defenderFaintCount,
    resolveEventCritMask(event, resolveEventHitCount(event)),
    resolveEventHitCount(event),
    !!event.attackerDynamaxed,
    event.attackerHitCounter || 0,
    event.powerDoubled,
    !!event.attackerMovedLast,
    !!event.defenderSwitchedIn,
    event.attackerMoveRepeatCount || 0,
    !!event.attackerDefenseCurled,
    cloneBoostSnapshot(event.attackerBoosts),
    cloneBoostSnapshot(event.defenderBoosts),
    event.attackerStatus || '',
    event.defenderStatus || '',
    event.attackerSnapshot,
    event.defenderSnapshot,
    context.attackerMatch?.playerKey,
    damagePokemonSignature(
      context.attackerMatch?.pokemon,
      hpOverridden(event.attackerStartHp, event.attackerMaxHp),
      typeof event.attackerFaintCount === 'number',
      typeof event.attackerStatus === 'string',
      context.relation === 'attacker',
      !!event.attackerSnapshot,
    ),
    context.defenderMatch?.playerKey,
    damagePokemonSignature(
      context.defenderMatch?.pokemon,
      hpOverridden(event.startHp, event.maxHp),
      typeof event.defenderFaintCount === 'number',
      typeof event.defenderStatus === 'string',
      context.relation === 'defender',
      !!event.defenderSnapshot,
    ),
    context.relation,
    context.influence,
    context.relevantStats,
    context.moveName,
    context.eventField,
    playerSignature(context.attackerMatch?.playerKey, !!event.attackerSide),
    playerSignature(context.defenderMatch?.playerKey, !!event.defenderSide),
    (['p1', 'p2', 'p3', 'p4'] as CalcdexPlayerKey[]).map(ruinSignature),
  ]);
};

// the roll cache is keyed by damage-event context, and a context's `signature` is a multi-KB JSON
// blob -- rehashing it on every one of the (candidates x contexts) roll-cache lookups was ~2/3 of
// the search's self time. Each distinct signature is interned to a short id used in its place. Ids
// are never reused (the counter only ever increases), so an evicted signature just misses the roll
// cache on its next sync instead of colliding with another context's rolls
const ContextIdStore = new Map<string, string>();
const MaxContextIdEntries = 4096;
let contextIdCounter = 0;

const internContextId = (
  signature: string,
): string => {
  const existing = ContextIdStore.get(signature);

  if (existing) {
    return existing;
  }

  const id = `c${++contextIdCounter}`;

  ContextIdStore.set(signature, id);

  if (ContextIdStore.size > MaxContextIdEntries) {
    ContextIdStore.delete(ContextIdStore.keys().next().value);
  }

  return id;
};

// the same (mon, event) context is resolved from every stage of the pipeline -- event selection,
// grouping, the phase 1 search and one re-search per modifier hypothesis -- so an event's signature
// was being rebuilt a dozen-plus times per sync, which is what made the cost scale with a long
// battle log. `state` doesn't change during a sync, so the resolution is memoized for the duration
// of one inferHackmonsSpread() call and cleared on its next entry
const DamageContextMemo = new Map<string, DamageEventContext>();

// everything below is invariant across the entire coordinate-descent search for a given defending
// Pokemon (the fuzzy roster lookups, move data/dex lookups, and field snapshot never depend on the
// candidate's nature/IVs/EVs) -- resolved once per event in searchBestCandidates() instead of on
// every one of the (up to thousands of) per-candidate evaluateCandidateEvent()/
// evaluateCandidateSpeedEvent() calls
const resolveDamageEventContext = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
): DamageEventContext => {
  const memoKey = `${candidatePokemon?.calcdexId || ''}|${event.id}`;
  const memoized = DamageContextMemo.get(memoKey);

  if (memoized) {
    return memoized;
  }

  const attackerMatch = findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId);
  const defenderMatch = findPokemonByLogName(state, event.defenderName, event.defenderKey, event.defenderId);
  const relation: EventRelation = attackerMatch?.pokemon?.calcdexId === candidatePokemon.calcdexId
    ? 'attacker'
    : defenderMatch?.pokemon?.calcdexId === candidatePokemon.calcdexId
      ? 'defender'
      : null;
  const moveName = resolveEventMoveName(state, event, attackerMatch?.pokemon);
  const influence = getMoveInfluence(state, { ...event, moveName });
  const relevantStats = new Set<Showdown.StatName>();
  const copied = eventCopiesCandidate(event, relation);

  if (
    copied
      || (influence.offensivePokemon === 'source' && relation === 'attacker')
      || (influence.offensivePokemon === 'target' && relation === 'defender')
  ) {
    influence.offensiveStats.forEach((stat) => relevantStats.add(stat));
  }

  if (
    copied
      || (influence.defensivePokemon === 'target' && relation === 'defender')
      || (influence.defensivePokemon === 'source' && relation === 'attacker')
  ) {
    influence.defensiveStats.forEach((stat) => relevantStats.add(stat));
  }

  // the candidate's HP only changes the rolls when it's the one taking damage in a %-HP battle
  // (it normalizes the rolls into the same % space as the observed damage)
  if (state.rules?.hpPercentage && relation === 'defender') {
    relevantStats.add('hp');
  }

  if (influence.dependsOnSpeed) {
    relevantStats.add('spe');
  }

  const context: Omit<DamageEventContext, 'signature' | 'id' | 'dex'> = {
    attackerMatch,
    defenderMatch,
    relation,
    copied,
    influence,
    relevantStats: StatNames.filter((stat) => relevantStats.has(stat)),
    moveName,
    eventField: applyEventFieldSnapshot(state.field, event.field),
  };

  const signature = damageContextSignature(state, event, context);
  const resolved: DamageEventContext = {
    ...context,
    signature,
    id: internContextId(signature),
    // invariant for the whole search (it only depends on the format), but getGenDexForFormat()
    // rebuilds the entire dex object on every call, so resolving it per candidate was ~14% of the
    // search on its own
    dex: getGenDexForFormat(state.format),
  };

  DamageContextMemo.set(memoKey, resolved);

  return resolved;
};

// a speed event's move priority as of the event, and whether it may have been raised past that: Prankster
// (Status moves), Gale Wings (Flying moves, full HP only) and Triage (healing moves) raise it silently,
// so unless the mover's ability is known -- our own side, or revealed -- the order may be priority alone
const eventMovePriority = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  side: 'faster' | 'slower',
): { priority: number; raisable: boolean; } => {
  const moveName = side === 'faster' ? event.moveName : event.slowerMoveName;

  // a mon KO'd before it acted never showed its move: a plain priority-0 one is the best guess
  if (!moveName) {
    return { priority: 0, raisable: false };
  }

  const move = getGenDexForFormat(state.format)?.moves.get(formatId(moveName) as never) as {
    priority?: number;
    category?: Showdown.MoveCategory;
    type?: Showdown.TypeName;
    flags?: { heal?: 1 | 0; };
  };
  const basePriority = (move?.priority || 0)
    + (formatId(moveName) === 'grassyglide' && event.field?.terrain === 'Grassy' ? 1 : 0);
  const prankster = move?.category === 'Status';
  const galeWings = move?.type === 'Flying';
  const triage = !!move?.flags?.heal;

  if (!prankster && !galeWings && !triage) {
    return { priority: basePriority, raisable: false };
  }

  const playerKey = side === 'faster' ? event.attackerKey : event.defenderKey;
  const snapshot = side === 'faster' ? event.attackerSnapshot : event.defenderSnapshot;
  const pokemon = side === 'faster'
    ? findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId)?.pokemon
    : findPokemonByLogName(state, event.defenderName, event.defenderKey, event.defenderId)?.pokemon;
  const id = side === 'faster' ? event.attackerId : event.defenderId;

  if (event.field?.neutralizingGas && gasSuppressesAbility(event.field, id, applyEventItem(pokemon, snapshot), snapshot)) {
    return { priority: basePriority, raisable: false };
  }

  if (playerKey !== state.authPlayerKey && !snapshot?.abilityConfirmed) {
    return { priority: basePriority, raisable: true };
  }

  const ability = formatId(snapshot?.revealedAbility || pokemon?.ability);

  if (galeWings && ability === 'galewings') {
    return { priority: basePriority, raisable: true };
  }

  return {
    priority: basePriority
      + (prankster && ability === 'prankster' ? 1 : 0)
      + (triage && ability === 'triage' ? 3 : 0),
    raisable: false,
  };
};

// Stall, Lagging Tail & Full Incense (and Mycelium Might, for Status moves) make their holder act last in
// its priority bracket, whatever its Speed -- knowable only for our own side or a revealed item/ability
const movesLastInBracket = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  side: 'faster' | 'slower',
): boolean => {
  const playerKey = side === 'faster' ? event.attackerKey : event.defenderKey;
  const snapshot = side === 'faster' ? event.attackerSnapshot : event.defenderSnapshot;
  const pokemon = side === 'faster'
    ? findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId)?.pokemon
    : findPokemonByLogName(state, event.defenderName, event.defenderKey, event.defenderId)?.pokemon;
  const ours = playerKey === state.authPlayerKey;
  const atEvent = applyEventItem(pokemon, snapshot);
  const id = side === 'faster' ? event.attackerId : event.defenderId;
  const ability = (ours || snapshot?.abilityConfirmed) && !gasSuppressesAbility(event.field, id, atEvent, snapshot)
    ? formatId(snapshot?.revealedAbility || pokemon?.ability)
    : null;
  const heldItem = ours
    ? atEvent?.item
    : snapshot?.itemLost ? null : (
      snapshot?.heldItem === undefined ? snapshot?.revealedItem : snapshot.heldItem
    ) as ItemName;
  const item = formatId(activeSpeedItem(heldItem, ability, event.field, snapshot, state.gen));
  const moveName = side === 'faster' ? event.moveName : event.slowerMoveName;
  const status = !!moveName && (getGenDexForFormat(state.format)?.moves.get(formatId(moveName) as never) as { category?: string; })?.category === 'Status';

  return ability === 'stall'
    || (ability === 'myceliummight' && status)
    || ['laggingtail', 'fullincense'].includes(item);
};

// T3 guard (audit finding, §12): a speed-order event only reflects raw Speed if BOTH moves shared the
// same priority bracket -- flushSpeedOrderEvents() (parseStepQueue.ts) builds a 'speed' event between
// every adjacent differing-attacker pair in a turn's move order with no priority filter at all, so a
// priority move going first (Gale Wings, Prankster, Quick Claw, ...) would otherwise be misread as a
// Speed-infeasibility (false Scarf-class T3 trigger) even though priority alone decided that order,
// independent of either mon's real Speed stat. Mirrors the existing Trick Room/Tailwind suppression
// pattern -- this just excludes the event from evidence entirely rather than proposing a competing
// hypothesis for it.
const eventHasPriorityMismatch = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
): boolean => {
  if (event.residualEffect) {
    return false;
  }

  const faster = eventMovePriority(state, event, 'faster');
  const slower = eventMovePriority(state, event, 'slower');

  // a raise only moves a mon earlier: one that still moved second at the first move's priority wasn't
  // raised, so only the first mover's possible raise leaves the order unreadable -- under Trick Room
  // the parser swapped the pair, and the first mover is the event's slower side
  return (event.trickRoom ? slower.raisable : faster.raisable)
    || faster.priority !== slower.priority
    || movesLastInBracket(state, event, 'faster')
    || movesLastInBracket(state, event, 'slower');
};

// Speed effects the log itself shows at the time, whoever's they are: a Protosynthesis/Quark Drive Speed
// boost and Slow Start
const observedSpeedMultiplier = (
  snapshot?: HackmonsInferencePokemonSnapshot,
): number => (snapshot?.boostedStat === 'spe' ? 1.5 : 1) * (snapshot?.slowStart ? 0.5 : 1);

// the known (other) mon's own Speed ability, where the event's field snapshot, status and item state
// decide it
const knownAbilitySpeedMultiplier = (
  pokemon: CalcdexPokemon,
  field: HackmonsInferenceFieldSnapshot,
  status: Showdown.PokemonStatus | '',
  snapshot?: HackmonsInferencePokemonSnapshot,
  gen?: number,
  residualEffect?: string,
): number => {
  const umbrella = formatId(pokemon?.dirtyItem ?? pokemon?.item) === 'utilityumbrella';

  switch (formatId(pokemon?.ability)) {
    case 'unburden': return (snapshot?.unburdenActive ?? snapshot?.itemLost) ? 2 : 1;
    case 'swiftswim': return !umbrella && ['Rain', 'Heavy Rain'].includes(field?.weather) ? 2 : 1;
    case 'chlorophyll': return !umbrella && ['Sun', 'Harsh Sunshine'].includes(field?.weather) ? 2 : 1;
    // A participant chipped by its weather cannot also get the immune ability's Speed boost.
    case 'sandrush': return field?.weather === 'Sand' && residualEffect !== 'Sandstorm' ? 2 : 1;
    case 'slushrush': return ['Hail', 'Snow'].includes(field?.weather) && residualEffect !== 'Hail' ? 2 : 1;
    case 'surgesurfer': return field?.terrain === 'Electric' ? 2 : 1;
    // x1.5 with any status, and paralysis no longer slows it (cancelling what applySpeedModifiers() applies)
    case 'quickfeet': return status === 'par' ? 1.5 / paralysisSpeedFactor(gen) : status ? 1.5 : 1;
    default: return 1;
  }
};

const resolveSpeedEventContext = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
): SpeedEventContext => {
  const samePriority = !event.speedOrderSuppressed && !eventHasPriorityMismatch(state, event);
  const fasterMatch = findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId);
  const slowerMatch = findPokemonByLogName(state, event.defenderName, event.defenderKey, event.defenderId);
  const relation: EventRelation = !fasterMatch?.pokemon || !slowerMatch?.pokemon
    ? null
    : fasterMatch.pokemon.calcdexId === candidatePokemon.calcdexId
      ? 'attacker'
      : slowerMatch.pokemon.calcdexId === candidatePokemon.calcdexId
        ? 'defender'
        : null;
  const otherMatch = relation === 'attacker' ? slowerMatch : fasterMatch;
  const otherSnapshot = relation === 'attacker' ? event.defenderSnapshot : event.attackerSnapshot;
  // only our own mon's Speed is known: an opponent's is a guess (in doubles, the very estimate being
  // fitted), and comparing against it is circular. Its item is the one held AT THE TIME (a Scarf
  // Knocked Off later still applied), never a Calcdex edit (dirtyItem)
  const otherPokemon = samePriority && relation && otherMatch?.playerKey === state.authPlayerKey
    ? applyEventItem({
      ...otherMatch.pokemon,
      dirtyItem: null,
      ...(otherSnapshot?.revealedAbility ? { ability: otherSnapshot.revealedAbility as AbilityName } : null),
    }, otherSnapshot)
    : null;
  // serverStats are the battle's real numbers; spreadStats follow any spread edit made in the Calcdex
  const otherRawSpe = otherPokemon ? (otherPokemon.serverStats?.spe || otherPokemon.spreadStats?.spe || null) : null;
  const otherId = relation === 'attacker' ? event.defenderId : event.attackerId;
  const otherAbilitySuppressed = gasSuppressesAbility(event.field, otherId, otherPokemon, otherSnapshot);
  const otherAbility = otherAbilitySuppressed ? NoAbility : otherPokemon?.ability;
  const otherItem = activeSpeedItem(otherPokemon?.item, otherAbility, event.field, otherSnapshot, state.gen);
  const candidateSnapshot = relation === 'attacker' ? event.attackerSnapshot : event.defenderSnapshot;
  const candidateAtEvent = relation ? applyEventItem({
    ...candidatePokemon,
    dirtyItem: null,
    ...(candidateSnapshot?.revealedAbility ? { ability: candidateSnapshot.revealedAbility as AbilityName } : null),
  }, candidateSnapshot) : null;
  const candidateId = relation === 'attacker' ? event.attackerId : event.defenderId;
  const candidateAbilitySuppressed = gasSuppressesAbility(event.field, candidateId, candidateAtEvent, candidateSnapshot);
  const candidateAbility = candidateSnapshot?.abilityConfirmed && !candidateAbilitySuppressed ? candidateAtEvent?.ability : null;
  const candidateItem = activeSpeedItem(candidateAtEvent?.item, candidateAbility, event.field, candidateSnapshot, state.gen);

  return {
    relation,
    samePriority,
    swappedSpeeds: event.attackerSnapshot?.speedSource === event.defenderId
      && event.defenderSnapshot?.speedSource === event.attackerId
      && !!event.attackerSnapshot?.speedSource,
    otherRawSpe,
    otherItemSpeedMultiplier: knownItemSpeedMultiplier(otherItem),
    otherPokemon: otherPokemon && { ...otherPokemon, item: otherItem, ability: otherAbility },
    otherAbilitySuppressed,
    candidateItemSpeedMultiplier: knownItemSpeedMultiplier(candidateItem),
    candidateAtEvent: candidateAtEvent && { ...candidateAtEvent, item: candidateItem },
    candidateAbilityConfirmed: !!candidateSnapshot?.abilityConfirmed,
    candidateAbilitySuppressed,
    gen: state.gen,
  };
};

interface CandidateSpeedValues {
  candidateSpeed: number;
  otherSpeed: number;
}

// the known mon's Speed as of the event: boosts, status, its event-time item & ability, observed
// effects and Tailwind (x2, chained with the rest like the sim's onModifySpe)
const resolveOtherSpeed = (
  event: HackmonsInferenceEvent,
  context: SpeedEventContext,
  rawSpeed = context?.otherRawSpe,
): number | null => {
  if (!context?.relation || !context.otherRawSpe) {
    return null;
  }

  const { relation, otherItemSpeedMultiplier } = context;
  const otherSnapshot = relation === 'attacker' ? event.defenderSnapshot : event.attackerSnapshot;
  const otherSide = relation === 'attacker' ? event.defenderSide : event.attackerSide;
  const otherStatus = relation === 'attacker' ? event.defenderStatus : event.attackerStatus;
  const otherBoosts = relation === 'attacker' ? event.defenderBoosts : event.attackerBoosts;
  const otherMultiplier = otherItemSpeedMultiplier
    * knownAbilitySpeedMultiplier(context.otherPokemon, event.field, otherStatus, otherSnapshot, context.gen, event.residualEffect)
    * (context.otherAbilitySuppressed ? 1 : observedSpeedMultiplier(otherSnapshot))
    * (otherSide?.isTailwind ? 2 : 1);

  return applySpeedModifiers(rawSpeed, otherBoosts, otherStatus, otherMultiplier, context.gen);
};

const resolveCandidateSpeed = (
  event: HackmonsInferenceEvent,
  candidateRawSpe: number,
  context: SpeedEventContext,
  modifierOverride?: ModifierOverride,
): number => {
  // modifierOverride is a HYPOTHESIS applied only to the candidate; the other (known) mon's speed
  // instead uses its own real item at the time (resolveOtherSpeed()) -- ignoring that (as this used
  // to) makes a real Scarf/Iron Ball on our own side look like a speed contradiction on the
  // candidate and produces a false modifier hypothesis for them instead
  const { relation } = context;
  const candidateSnapshot = relation === 'attacker' ? event.attackerSnapshot : event.defenderSnapshot;
  const candidateSide = relation === 'attacker' ? event.attackerSide : event.defenderSide;
  const candidateStatus = relation === 'attacker' ? event.attackerStatus : event.defenderStatus;
  // a hypothesized ability (a conditional Speed class's own condition, per pair), else a revealed one
  const abilityHolder = context.candidateAbilitySuppressed ? null : (
    modifierOverride?.ability
      ? { ...context.candidateAtEvent, ability: modifierOverride.ability }
      : context.candidateAbilityConfirmed ? context.candidateAtEvent : null
  );
  const overrideItem = modifierOverride?.item && activeSpeedItem(
    modifierOverride.item,
    abilityHolder?.ability,
    event.field,
    candidateSnapshot,
    context.gen,
  );
  const candidateMultiplier = (context.candidateAbilitySuppressed ? 1 : modifierOverride?.speedMultiplier || 1)
    * (modifierOverride?.item ? knownItemSpeedMultiplier(overrideItem) : context.candidateItemSpeedMultiplier)
    * (abilityHolder
      ? knownAbilitySpeedMultiplier(abilityHolder, event.field, candidateStatus, candidateSnapshot, context.gen, event.residualEffect)
      : 1)
    * (context.candidateAbilitySuppressed ? 1 : observedSpeedMultiplier(candidateSnapshot))
    * (candidateSide?.isTailwind ? 2 : 1);
  return relation === 'attacker'
    ? applySpeedModifiers(candidateRawSpe, event.attackerBoosts, event.attackerStatus, candidateMultiplier, context.gen)
    : applySpeedModifiers(candidateRawSpe, event.defenderBoosts, event.defenderStatus, candidateMultiplier, context.gen);
};

const resolveCandidateSpeedValues = (
  event: HackmonsInferenceEvent,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
  context: SpeedEventContext,
  modifierOverride?: ModifierOverride,
): CandidateSpeedValues | null => {
  const candidateRawSpe = candidateSpreadStats?.spe;
  const otherSpeed = resolveOtherSpeed(event, context, context.swappedSpeeds ? candidateRawSpe : undefined);
  const candidateActorRawSpe = context.swappedSpeeds ? context.otherRawSpe : candidateRawSpe;

  return otherSpeed != null && candidateRawSpe && candidateActorRawSpe
    ? { candidateSpeed: resolveCandidateSpeed(event, candidateActorRawSpe, context, modifierOverride), otherSpeed }
    : null;
};

const evaluateCandidateSpeedEvent = (
  event: HackmonsInferenceEvent,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
  context: SpeedEventContext,
  modifierOverride?: ModifierOverride,
): number => {
  if (!context?.samePriority || !context.otherRawSpe) {
    return 0;
  }

  const speedValues = resolveCandidateSpeedValues(
    event,
    candidateSpreadStats,
    context,
    modifierOverride,
  );

  if (!speedValues) {
    return 32;
  }

  // Showdown breaks exact speed ties by coin flip, so moving first only requires >= (not strictly >)
  // the other mon's speed -- and moving second only requires <=. Treating equality as a violation
  // (the previous +1/-1) fabricates a contradiction whenever a mon is observed on both sides of a
  // true tie, which pushes the search away from the correct Spe instead of settling on it.
  if (context.relation === 'attacker') {
    return speedValues.otherSpeed - speedValues.candidateSpeed;
  }

  return speedValues.candidateSpeed - speedValues.otherSpeed;
};

interface DamageEventGroup {
  event: HackmonsInferenceEvent;
  context: DamageEventContext;
  count: number;

  // this search's own terms for the group, keyed by groupTermKey() (see scoreCandidate())
  termStats?: Showdown.StatName[];
  terms?: Map<number, CandidateEventTerm>;
}

// within one search a group's context, hypothesis & observation are fixed, so its term varies only with
// the candidate stats the calc reads (plus the candidate's HP on the percent-HP path, see
// eventObservationKey()) -- packed 12 bits apiece into one safe integer, so a repeat lookup builds no
// strings. null when they don't fit (more than 4 stats, or a stat past 4094), which falls through to
// the string-keyed path
const groupTermKey = (
  group: DamageEventGroup,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
): number | null => {
  if (!group.termStats) {
    const relevantStats = group.context?.relevantStats || [];

    group.termStats = group.event.maxHp === 100 && !relevantStats.includes('hp')
      ? [...relevantStats, 'hp']
      : [...relevantStats];
  }

  if (group.termStats.length > 4) {
    return null;
  }

  let key = 0;

  for (const stat of group.termStats) {
    const value = (candidateSpreadStats?.[stat] ?? -1) + 1;

    if (value < 0 || value > 4095) {
      return null;
    }

    key = (key * 4096) + value;
  }

  return key;
};

interface CandidateScore {
  score: number;
  infeasible: number;
}

// scoreCandidate()'s per-event term, remembered next to the event's cached rolls: re-scoring a spread on a
// later sync (or under another pass/hypothesis) then only pays for events it hasn't seen yet
// a candidate's stats are a pure function of the mon's base-stat inputs and the spread being tried -- and
// the search asks for the same spreads over and over (passes, centring, every modifier hypothesis). Scoped
// to the mon object, which the sync re-clones every time, so nothing outlives the state it was built from
const SpreadStatsMemo = new WeakMap<CalcdexPokemon, Map<string, Partial<Showdown.StatsTable>>>();

const spreadStatsFor = (
  format: string,
  pokemon: CalcdexPokemon,
  nature: Showdown.PokemonNature,
  ivs: Showdown.StatsTable,
  evs: Showdown.StatsTable,
  // the search's own candidateKey() for this spread, when it already has one (saves rebuilding it)
  spreadKey?: string,
): Partial<Showdown.StatsTable> => {
  let memo = SpreadStatsMemo.get(pokemon);

  if (!memo) {
    memo = new Map();
    SpreadStatsMemo.set(pokemon, memo);
  }

  const key = [
    format,
    pokemon.speciesForme,
    pokemon.transformedForme,
    pokemon.level,
    pokemon.transformedLevel,
    pokemon.dirtyBaseStats ? JSON.stringify(pokemon.dirtyBaseStats) : '',
    spreadKey ?? [nature, ...StatNames.map((stat) => ivs?.[stat]), ...StatNames.map((stat) => evs?.[stat])].join(':'),
  ].join('|');
  let stats = memo.get(key);

  if (!stats) {
    // exactly the fields calcPokemonSpreadStats() reads -- spreading the whole mon here was most of its cost
    stats = calcPokemonSpreadStats(format, {
      baseStats: pokemon.baseStats,
      dirtyBaseStats: pokemon.dirtyBaseStats,
      transformedForme: pokemon.transformedForme,
      transformedBaseStats: pokemon.transformedBaseStats,
      transformedLevel: pokemon.transformedLevel,
      level: pokemon.level,
      nature,
      ivs,
      evs,
    });
    memo.set(key, stats);
  }

  return stats;
};

const scoreCandidateEvent = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
  nature: Showdown.PokemonNature,
  ivs: Showdown.StatsTable,
  evs: Showdown.StatsTable,
  candidateSpreadStats: Partial<Showdown.StatsTable>,
  context: DamageEventContext,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
): CandidateEventTerm => {
  const rollKey = context?.relation && context.dex
    ? eventRollKey(context, candidateSpreadStats, modifierOverride)
    : null;
  const observationKey = rollKey ? eventObservationKey(state, event, candidateSpreadStats) : null;
  const cachedEntry = rollKey ? rollCache?.get(rollKey) : null;
  const cached = cachedEntry?.terms?.get(observationKey);

  if (cached) {
    touchRollEntry(rollCache, rollKey, cachedEntry);

    return cached;
  }

  const match = evaluateCandidateEvent(
    state,
    event,
    candidatePokemon,
    nature,
    ivs,
    evs,
    candidateSpreadStats,
    context,
    rollCache,
    modifierOverride,
  );
  const term: CandidateEventTerm = { logLikelihood: match.logLikelihood, rangeDistance: match.rangeDistance };
  const entry = rollKey && !match.error ? rollCache?.get(rollKey) : null;

  if (entry) {
    entry.terms = entry.terms || new Map();
    entry.terms.set(observationKey, term);
  }

  return term;
};

const scoreCandidate = (
  state: CalcdexBattleState,
  damageGroups: DamageEventGroup[],
  speedEvents: HackmonsInferenceEvent[],
  defender: CalcdexPokemon,
  nature: Showdown.PokemonNature,
  ivs: Showdown.StatsTable,
  evs: Showdown.StatsTable,
  speedContexts: Map<string, SpeedEventContext>,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
  spreadKey?: string,
): CandidateScore => {
  const candidateSpreadStats = spreadStatsFor(state.format, defender, nature, ivs, evs, spreadKey);
  let score = 0;
  // how many observations this spread makes outright IMPOSSIBLE (not merely unlikely). The likelihood
  // alone can't stand in for this: an in-range-but-unattainable observation -- one that sits between
  // two adjacent damage rolls -- has the same ~0 model probability as a genuinely out-of-range one, so
  // both collapse onto the contamination floor and become indistinguishable to `score`. Only the
  // median-centering pass reads this, to keep itself from recentring an event out of range
  let infeasible = 0;

  speedEvents.forEach((event) => {
    const context = speedContexts.get(event.id);

    if (!context?.samePriority || !context.otherRawSpe) {
      return;
    }

    const speedValues = resolveCandidateSpeedValues(
      event,
      candidateSpreadStats,
      context,
      modifierOverride,
    );

    if (!speedValues) {
      score += ErrorEventLogLikelihood;
      return;
    }

    const margin = context.relation === 'attacker'
      ? speedValues.otherSpeed - speedValues.candidateSpeed
      : speedValues.candidateSpeed - speedValues.otherSpeed;

    if (margin > 0) {
      infeasible += 1;
    }

    score += speedEventLogLikelihood(margin, speedValues.candidateSpeed, speedValues.otherSpeed);
  });

  damageGroups.forEach((group) => {
    const { event, context, count } = group;
    const localKey = groupTermKey(group, candidateSpreadStats);
    let term = localKey === null ? null : group.terms?.get(localKey);

    if (!term) {
      term = scoreCandidateEvent(
        state,
        event,
        defender,
        nature,
        ivs,
        evs,
        candidateSpreadStats,
        context,
        rollCache,
        modifierOverride,
      );

      if (localKey !== null) {
        group.terms = group.terms || new Map();
        group.terms.set(localKey, term);
      }
    }

    if (term.rangeDistance > 0) {
      infeasible += count;
    }

    score += term.logLikelihood * count;
  });

  return { score, infeasible };
};

const isInRangeMatch = (
  match: HackmonsDamageMatch,
): boolean => (
  !match?.error
    && !!match?.rollRange
    // a KO's observed damage is overkill-truncated at the defender's remaining HP, so any roll range
    // whose max covers the observation is a perfect fit -- only the upper bound applies
    && (match.censored || match.observedDamage >= match.rollRange[0])
    && match.observedDamage <= match.rollRange[1]
);

// tags a non-error match that missed the modeled roll range with *why*: observed damage above the
// modeled max points at an uninferred damage-boosting factor, below the modeled min at a
// damage-reducing one. This never blocks publishing the rest of the estimate -- it's groundwork for a
// later curated item/ability modifier search (deferred), not a search feature itself yet
const outlierDirection = (
  match: HackmonsDamageMatch,
): HackmonsDamageOutlier | null => {
  if (match?.error || !match?.rollRange) {
    return null;
  }

  if (match.observedDamage > match.rollRange[1]) {
    return 'too-high';
  }

  // a KO's observed damage is truncated at the defender's remaining HP, so landing under the modeled
  // min is expected (overkill), not evidence of a damage-reducing modifier
  if (!match.censored && match.observedDamage < match.rollRange[0]) {
    return 'too-low';
  }

  return null;
};

const extremalSpread = (
  format: string,
  stats: Showdown.StatName[],
  direction: 'high' | 'low',
): { nature: Showdown.PokemonNature; ivs: Showdown.StatsTable; evs: Showdown.StatsTable; } => {
  const ivs = blankSpread(DefaultIv);
  const evs = blankSpread(DefaultEv);

  stats.forEach((stat) => {
    ivs[stat] = direction === 'high' ? 31 : 0;
    evs[stat] = direction === 'high' ? 252 : 0;
  });

  if (stats.length !== 1) {
    return {
      nature: NeutralNature,
      ivs,
      evs,
    };
  }

  const [stat] = stats;
  const nature = PokemonNatures.find((candidateNature) => {
    const natureData = getGenDexForFormat(format)?.natures.get(formatId(candidateNature) as never) as {
      plus?: Showdown.StatNameNoHp;
      minus?: Showdown.StatNameNoHp;
    };

    // The calc Dex can represent a neutral nature with the same stat in both fields.
    return natureData?.plus !== natureData?.minus && (direction === 'high'
      ? natureData?.plus === stat
      : natureData?.minus === stat);
  }) || NeutralNature;

  return { nature, ivs, evs };
};

// a copier's hit reads the spread on both sides, so no single direction maximises it: the most damage
// comes with the attacking stats high and the defending ones low, the least the other way round
const copierExtremalSpread = (
  format: string,
  raise: Showdown.StatNameNoHp[],
  lower: Showdown.StatNameNoHp[],
): { nature: Showdown.PokemonNature; ivs: Showdown.StatsTable; evs: Showdown.StatsTable; } => {
  const ivs = blankSpread(DefaultIv);
  const evs = blankSpread(DefaultEv);
  const raised = raise.filter((stat) => !lower.includes(stat));
  const lowered = lower.filter((stat) => !raise.includes(stat));

  raised.forEach((stat) => {
    ivs[stat] = 31;
    evs[stat] = 252;
  });

  lowered.forEach((stat) => {
    ivs[stat] = 0;
    evs[stat] = 0;
  });

  const nature = PokemonNatures.find((candidateNature) => {
    const natureData = getGenDexForFormat(format)?.natures.get(formatId(candidateNature) as never) as {
      plus?: Showdown.StatNameNoHp;
      minus?: Showdown.StatNameNoHp;
    };

    return raised.includes(natureData?.plus) && lowered.includes(natureData?.minus);
  }) || NeutralNature;

  return { nature, ivs, evs };
};

const evaluateExtremalFeasibility = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  candidatePokemon: CalcdexPokemon,
  context: DamageEventContext,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
): HackmonsExtremalFeasibility => {
  const stats = context.relevantStats.filter((stat) => stat !== 'hp') as Showdown.StatNameNoHp[];

  if (!stats.length || event.eventType === 'speed') {
    return {};
  }

  const { offensiveStats, defensiveStats } = context.influence;
  const high = context.copied
    ? copierExtremalSpread(state.format, offensiveStats, defensiveStats)
    : extremalSpread(state.format, stats, 'high');
  const low = context.copied
    ? copierExtremalSpread(state.format, defensiveStats, offensiveStats)
    : extremalSpread(state.format, stats, 'low');
  const highSpreadStats = calcPokemonSpreadStats(state.format, {
    ...candidatePokemon,
    nature: high.nature,
    ivs: high.ivs,
    evs: high.evs,
  });
  const lowSpreadStats = calcPokemonSpreadStats(state.format, {
    ...candidatePokemon,
    nature: low.nature,
    ivs: low.ivs,
    evs: low.evs,
  });
  const highMatch = evaluateCandidateEvent(
    state,
    event,
    candidatePokemon,
    high.nature,
    high.ivs,
    high.evs,
    highSpreadStats,
    context,
    rollCache,
    modifierOverride,
  );
  const lowMatch = evaluateCandidateEvent(
    state,
    event,
    candidatePokemon,
    low.nature,
    low.ivs,
    low.evs,
    lowSpreadStats,
    context,
    rollCache,
    modifierOverride,
  );

  return {
    high: highMatch,
    low: lowMatch,
    highInfeasible: outlierDirection(highMatch) === 'too-high',
    lowInfeasible: !lowMatch?.censored && outlierDirection(lowMatch) === 'too-low',
  };
};

interface ModifierTrigger {
  event: HackmonsInferenceEvent;
  context: DamageEventContext;
  outlier: HackmonsDamageOutlier;
  feasibility: HackmonsExtremalFeasibility;
}

interface ModifierSearchResult {
  candidate: SpreadCandidate;
  matches: HackmonsDamageMatch[];
  inferredModifier: HackmonsInferredModifier;
  // a second class adopted WITH it (the other slot): two hidden effects at once, which neither alone
  // fits without breaking the hits the other explains
  companion?: HackmonsInferredModifier;
  remainingOutliers: number;
  score: number;
}

// every class an adopted search result stands for
const adoptedClasses = (
  result: ModifierSearchResult,
): HackmonsModifierClass[] => [result?.inferredModifier?.modifier, result?.companion?.modifier].filter(Boolean);

const adoptedOverrideOf = (
  result: ModifierSearchResult,
): ModifierOverride => (result ? mergeModifierOverrides(...adoptedClasses(result).map(modifierOverrideFromClass)) : undefined);

const candidateAbilityPinned = (
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  contexts: Map<string, DamageEventContext>,
): boolean => events.some((event) => {
  const context = contexts.get(event.id);

  return (
    (context?.relation === 'attacker' && event.attackerSnapshot?.abilityConfirmed)
      || (context?.relation === 'defender' && event.defenderSnapshot?.abilityConfirmed)
  ) && !!candidatePokemon;
});

const candidateItemPinned = (
  candidatePokemon: CalcdexPokemon,
): boolean => !!formatId(candidatePokemon?.item || candidatePokemon?.prevItem);

// disqualifying evidence (extension, §11): Life Orb's `[from] item: Life Orb` recoil is unconditional
// on every hit except under Magic Guard/some Sheer Force interactions -- both rare, and abilities are
// usually unconfirmed in Hackmons, so this can't be a certainty check. If the candidate has ever
// landed an attacking hit and recoil never once showed up, reject the Life-Orb-shaped hypothesis
// outright (accepted false-negative risk on the rare exception abilities, documented in the spec)
const candidateRecoilObserved = (
  events: HackmonsInferenceEvent[],
  contexts: Map<string, DamageEventContext>,
): boolean => events.some((event) => (
  event.eventType !== 'speed'
    && contexts.get(event.id)?.relation === 'attacker'
    && !!event.recoilObserved
));

// disqualifying evidence (extension, §11): a Choice item locks the holder into repeating the same
// move until it switches out, so two DISTINCT moves observed while continuously active (same
// `attackerStint`) prove no Choice item is held, for the rest of the battle -- a per-mon fact, not
// per-event. V1 only checks DAMAGING moves (no non-damaging move-usage stream is threaded through
// the parser yet), so a status move used mid-lock isn't caught -- documented limitation.
const hasChoiceLockViolation = (
  events: HackmonsInferenceEvent[],
  contexts: Map<string, DamageEventContext>,
): boolean => {
  const movesByStint = new Map<number, Set<string>>();

  events.forEach((event) => {
    if (event.eventType === 'speed'
      || contexts.get(event.id)?.relation !== 'attacker'
      || event.attackerDynamaxed
      || itemSuppressed(event.field, event.attackerSnapshot)) {
      return;
    }

    const stint = event.attackerStint ?? 0;
    const moves = movesByStint.get(stint) || new Set<string>();

    moves.add(formatId(event.moveName));
    movesByStint.set(stint, moves);
  });

  return [...movesByStint.values()].some((moves) => moves.size > 1);
};

// audit fold F3: replaces the old hardcoded 'ChoiceModifierIds'/'item-both-1.3' id checks -- a
// class's disqualifying evidence is now declared on the catalog entry itself (see A1's split above,
// where the item-slot Choice Band class keeps 'choice-lock' but the ability-slot Gorilla
// Tactics/Hustle class doesn't), so adding a future disqualifiable class is a data change, not a new
// branch here or at the speed-side call site below
const disqualifiedByEvidence = (
  modifier: HackmonsModifierClass,
  choiceLockDisqualified: boolean,
  recoilDisqualifiesLifeOrb: boolean,
): boolean => (
  (modifier.disqualifiers?.includes('choice-lock') && choiceLockDisqualified)
    || (modifier.disqualifiers?.includes('no-recoil') && recoilDisqualifiesLifeOrb)
);

// shared between the damage-side and speed-side hypothesis searches so an already-adopted modifier
// on one side (e.g. a damage-side item) isn't also offered as a speed-side item hypothesis -- a mon
// can only hold one item, though item + ability modifiers can coexist
const computePinnedSlots = (
  candidatePokemon: CalcdexPokemon,
  events: HackmonsInferenceEvent[],
  contexts: Map<string, DamageEventContext>,
  additionallyPinned?: HackmonsModifierSlot,
): Set<'item' | 'ability'> => {
  const pinned = new Set<'item' | 'ability'>();

  if (candidateItemPinned(candidatePokemon)) {
    pinned.add('item');
  }

  if (candidateAbilityPinned(events, candidatePokemon, contexts)) {
    pinned.add('ability');
  }

  if (additionallyPinned) {
    pinned.add(additionallyPinned);
  }

  return pinned;
};

// the candidate's own CalcdexPokemon for this event's role -- resolveEventRelation() already
// guarantees attackerMatch/defenderMatch resolves to the candidate on whichever side `relation`
// names, so this is just picking the right side rather than a fresh lookup
const eventCandidatePokemon = (
  context: DamageEventContext,
): CalcdexPokemon => (
  context?.relation === 'attacker' ? context.attackerMatch?.pokemon : context.defenderMatch?.pokemon
);

// species-conditional predicate (Eviolite): reads the real dex's `nfe` flag rather than hand-rolling
// an NFE species list, same accessor pattern as every other dex lookup in this file
const isCandidateNfe = (
  state: CalcdexBattleState,
  context: DamageEventContext,
): boolean => {
  const pokemon = eventCandidatePokemon(context);
  const dex = getGenDexForFormat(state.format);
  // every modelled event is of an untransformed mon (see applyEventPokemonSnapshot())
  const speciesId = formatId(pokemon?.speciesForme);

  return !!speciesId && !!dex?.species.get(speciesId as never)?.nfe;
};

interface ModifierProposalRule {
  id: string;
  relation: 'attacker' | 'defender';
  outlierDirection: HackmonsDamageOutlier;
  offensiveStats?: ('atk' | 'spa')[];
  defensiveStats?: ('def' | 'spd')[];
  proposeWhen?: (state: CalcdexBattleState, event: HackmonsInferenceEvent, context: DamageEventContext) => boolean;
}

// audit fold F2: one data row per T1 magnitude class, replacing the old inline if-chain --
// `directEvidence` classes (Parental Bond, Group 4's -ate/Normalize) aren't here, they're proposed by
// their own trigger collectors instead (collectParentalBondTriggers/collectTypeChangeTrigger), since
// their evidence shape isn't a single-event magnitude outlier at all
const ModifierProposalRules: ModifierProposalRule[] = [
  {
    id: 'ability-atk-2', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['atk'],
  },
  {
    id: 'item-atk-1.5', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['atk'],
  },
  {
    id: 'ability-atk-1.5', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['atk'],
  },
  {
    id: 'item-atk-1.1', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['atk'],
  },
  {
    id: 'item-both-1.3', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['atk', 'spa'],
  },
  {
    id: 'item-spa-1.5', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['spa'],
  },
  {
    id: 'item-spa-1.1', relation: 'attacker', outlierDirection: 'too-high', offensiveStats: ['spa'],
  },
  {
    id: 'ability-waterbubble-water-dealt-2',
    relation: 'attacker',
    outlierDirection: 'too-high',
    offensiveStats: ['atk', 'spa'],
    proposeWhen: (state, event) => getMoveData(state, event)?.type === 'Water',
  },
  {
    id: 'ability-tintedlens-resisted-dealt-2',
    relation: 'attacker',
    outlierDirection: 'too-high',
    proposeWhen: (_state, event) => event.effectiveness === 'resisted',
  },
  {
    id: 'item-superdealt-1.2',
    relation: 'attacker',
    outlierDirection: 'too-high',
    proposeWhen: (_state, event) => event.effectiveness === 'super',
  },
  {
    id: 'ability-analytic',
    relation: 'attacker',
    outlierDirection: 'too-high',
    proposeWhen: (state, event) => state.gen >= 5 && event.attackerMovedLast === true,
  },
  {
    id: 'ability-atk-0.5', relation: 'attacker', outlierDirection: 'too-low', offensiveStats: ['atk'],
  },

  {
    id: 'ability-def-2', relation: 'defender', outlierDirection: 'too-low', defensiveStats: ['def'],
  },
  {
    id: 'ability-special-taken-0.5', relation: 'defender', outlierDirection: 'too-low', defensiveStats: ['spd'],
  },
  {
    id: 'item-spd-1.5', relation: 'defender', outlierDirection: 'too-low', defensiveStats: ['spd'],
  },
  {
    id: 'item-eviolite-defspd-1.5',
    relation: 'defender',
    outlierDirection: 'too-low',
    defensiveStats: ['def', 'spd'],
    proposeWhen: (state, _event, context) => isCandidateNfe(state, context),
  },
  {
    id: 'ability-se-taken-0.75',
    relation: 'defender',
    outlierDirection: 'too-low',
    proposeWhen: (_state, event) => event.effectiveness === 'super',
  },
  {
    id: 'ability-full-hp-taken-0.5',
    relation: 'defender',
    outlierDirection: 'too-low',
    proposeWhen: (_state, event) => event.startHp === event.maxHp,
  },
  {
    id: 'ability-thickfat-fireice-0.5',
    relation: 'defender',
    outlierDirection: 'too-low',
    proposeWhen: (state, event) => ['Fire', 'Ice'].includes(getMoveData(state, event)?.type),
  },
  {
    id: 'ability-heatproof-fire-taken-0.5',
    relation: 'defender',
    outlierDirection: 'too-low',
    proposeWhen: (state, event) => getMoveData(state, event)?.type === 'Fire',
  },
  {
    id: 'ability-purifyingsalt-ghost-taken-0.5',
    relation: 'defender',
    outlierDirection: 'too-low',
    proposeWhen: (state, event) => getMoveData(state, event)?.type === 'Ghost',
  },
  {
    // `too-high` twins: the defender takes MORE than max roll from a Fire hit
    id: 'ability-fluffy-fire-taken-2',
    relation: 'defender',
    outlierDirection: 'too-high',
    proposeWhen: (state, event) => getMoveData(state, event)?.type === 'Fire',
  },
  {
    id: 'ability-dryskin-fire-taken-1.25',
    relation: 'defender',
    outlierDirection: 'too-high',
    proposeWhen: (state, event) => getMoveData(state, event)?.type === 'Fire',
  },
];

const modifierClassesForTrigger = (
  state: CalcdexBattleState,
  trigger: ModifierTrigger,
  pinnedSlots: Set<'item' | 'ability'>,
  contradictingEventIds: Set<string>,
): HackmonsModifierClass[] => {
  const { event, context, outlier } = trigger;

  // an effectiveness-contradicting event (T4's signature) can ONLY be explained by a type-changing
  // ability (Group 4) -- a plain magnitude ability/item never touches the battle log's effectiveness
  // line, so proposing one here would just be a wrong explanation that happens to also fit the damage
  // numbers (Case D). typeChangeModifierClasses() is what proposes the correct hypothesis for it.
  // Audit fold F4: the contradicting-event set is computed once by collectTypeChangeTrigger() and
  // passed in here, rather than re-running eventEffectivenessContradicts() per trigger.
  if (contradictingEventIds.has(event.id)) {
    return [];
  }

  return ModifierProposalRules
    .filter((rule) => (
      rule.relation === context.relation
        && rule.outlierDirection === outlier
        && (!rule.offensiveStats || rule.offensiveStats.includes(context.influence.offensiveStat as 'atk' | 'spa'))
        && (!rule.defensiveStats || rule.defensiveStats.includes(context.influence.defensiveStat as 'def' | 'spd'))
        && (!rule.proposeWhen || rule.proposeWhen(state, event, context))
    ))
    .map((rule) => modifierById(rule.id))
    .filter((modifier) => modifier && !pinnedSlots.has(modifier.slot));
};

const collectModifierTriggers = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  matches: HackmonsDamageMatch[],
  contexts: Map<string, DamageEventContext>,
  rollCache?: RollCache,
): ModifierTrigger[] => events
  .filter((event) => event.eventType !== 'speed')
  .map((event) => {
    const match = matches.find((candidateMatch) => candidateMatch?.eventId === event.id);
    const outlier = outlierDirection(match);
    const context = contexts.get(event.id);

    if (!outlier || match?.error || !context?.relation) {
      return null;
    }

    // every published outlier gets its classes searched -- one some extreme spread could reach but the
    // joint fit couldn't used to get none, and a crit was skipped outright (crits are modelled), so the
    // hit stood unexplained. Screening (support, collateral) still decides which classes survive
    const feasibility = evaluateExtremalFeasibility(state, event, candidatePokemon, context, rollCache);

    return {
      event,
      context,
      outlier,
      feasibility,
    };
  })
  .filter(Boolean);

interface JointConflictTrigger {
  offensiveStat: 'atk' | 'spa';
  // too-high: the outliers are the boosted moves; too-low: the in-range ones are, and the fit inflated
  // the stat to cover their boost (a Silk Scarf Double-Edge fits, its Earthquake reads too low)
  direction: HackmonsDamageOutlier;
  outlierEvents: { event: HackmonsInferenceEvent; context: DamageEventContext; }[];
  inRangeEvents: { event: HackmonsInferenceEvent; context: DamageEventContext; }[];
}

// T2 (joint conflict, Group 3's signature): unlike T1, no single event here needs to be
// extremal-infeasible -- the signature is that the CURRENT best joint candidate already leaves some
// same-stat, same-relation events outlier-tagged while others of the same stat fit fine (Case C:
// Thunderbolt too-high, Water Pulse in-range, both ruled by the same SpA)
const collectJointConflictTriggers = (
  events: HackmonsInferenceEvent[],
  matches: HackmonsDamageMatch[],
  contexts: Map<string, DamageEventContext>,
): JointConflictTrigger[] => {
  const byStat = new Map<'atk' | 'spa', { event: HackmonsInferenceEvent; context: DamageEventContext; match: HackmonsDamageMatch; }[]>();

  events
    .filter((event) => event.eventType !== 'speed')
    .forEach((event) => {
      const context = contexts.get(event.id);
      const match = matches.find((candidateMatch) => candidateMatch?.eventId === event.id);

      if (
        context?.relation !== 'attacker'
          || match?.error
          || !['atk', 'spa'].includes(context.influence.offensiveStat)
      ) {
        return;
      }

      const stat = context.influence.offensiveStat as 'atk' | 'spa';
      const list = byStat.get(stat) || [];

      list.push({ event, context, match });
      byStat.set(stat, list);
    });

  const triggers: JointConflictTrigger[] = [];

  byStat.forEach((list, offensiveStat) => {
    const inRangeEvents = list
      .filter(({ match }) => isInRangeMatch(match))
      .map(({ event, context }) => ({ event, context }));

    (['too-high', 'too-low'] as HackmonsDamageOutlier[]).forEach((direction) => {
      const outlierEvents = list
        .filter(({ match }) => outlierDirection(match) === direction)
        .map(({ event, context }) => ({ event, context }));

      if (outlierEvents.length && inRangeEvents.length) {
        triggers.push({
          offensiveStat,
          direction,
          outlierEvents,
          inRangeEvents,
        });
      }
    });
  });

  return triggers;
};

// scope selection (§5): the boosted subset must share the scope dimension AND the unboosted subset
// must fall outside it -- Case C's "Electric scope fits, 'special moves' scope doesn't". Global
// classes are deliberately NOT proposed here (that's T1's job); A2's collateral check downstream is
// what actually rejects a global hypothesis if one gets proposed by T1 for the same events
const jointConflictModifierClasses = (
  state: CalcdexBattleState,
  candidatePokemon: CalcdexPokemon,
  trigger: JointConflictTrigger,
  pinnedSlots: Set<'item' | 'ability'>,
): HackmonsModifierClass[] => {
  const classes: HackmonsModifierClass[] = [];
  const [boosted, unboosted] = trigger.direction === 'too-high'
    ? [trigger.outlierEvents, trigger.inRangeEvents]
    : [trigger.inRangeEvents, trigger.outlierEvents];
  const unboostedTypes = new Set(unboosted.map(({ event }) => getMoveData(state, event)?.type).filter(Boolean));
  // each type the boosted moves have and the unboosted ones don't is a candidate scope; the collateral
  // check downstream rejects any that would knock a fitting hit out of range
  const boostedTypes = new Set(boosted
    .map(({ event }) => getMoveData(state, event)?.type)
    .filter((type) => !!type && !unboostedTypes.has(type)));

  boostedTypes.forEach((type) => {
    if (!pinnedSlots.has('item') && TypeBoostItemByType[type]) {
      classes.push(itemTypeBoostClass(type));
    }

    if (!pinnedSlots.has('ability') && TypeBoostAbilityByType[type]) {
      classes.push(abilityTypeBoostClass(type));
    }
  });

  if (!pinnedSlots.has('ability')) {
    const boostedAllStab = boosted.every(({ event }) => isEventStabMove(state, event, candidatePokemon));
    const unboostedNoneStab = unboosted.every(({ event }) => !isEventStabMove(state, event, candidatePokemon));

    if (boostedAllStab && unboostedNoneStab) {
      classes.push(AdaptabilityModifier);
    }

    if (state.gen >= 5 && boosted.some(({ event }) => event.attackerMovedLast === true)
      && unboosted.some(({ event }) => event.attackerMovedLast === false)) {
      classes.push(modifierById('ability-analytic'));
    }
  }

  return classes;
};

const ParentalBondModifier: HackmonsModifierClass = {
  id: 'ability-parental-bond',
  slot: 'ability',
  scope: 'extra-hit',
  multiplier: 1.25,
  representative: 'Parental Bond',
  examples: ['Parental Bond'],
  directEvidence: true,
};

// Parental Bond's second hit is 25% power in gen 9; allow for roll variance on BOTH hits
// independently (each rolls ~85-100% of its own max) rather than requiring an exact 0.25 ratio
const ParentalBondSecondHitRatioRange: [number, number] = [0.15, 0.35];

interface ParentalBondTrigger {
  event: HackmonsInferenceEvent;
  context: DamageEventContext;
}

// direct hit-shape evidence (extension, §11), independent of outlier magnitude -- Showdown's own log
// marks Parental Bond's extra hit with a `-hitcount|...|2` line, same as any real dex multi-hit move
// (Double Kick, Bullet Seed, ...), so `multiHit`/`hits` alone can't distinguish it -- the naive
// "2 equal-power hits" assumption `evaluateCandidateEvent()` otherwise applies would silently produce
// a plausible-looking but WRONG (low) Atk/SpA fit with no outlier warning at all. The distinguishing
// signature is the RATIO: a real 2-hit move's hits are roughly equal, Parental Bond's second is ~25%
// of the first -- near-impossible for an equal-power move to land by chance.
// Parental Bond's own `onPrepareHit()` in the sim bails out on a move that's already `multihit`, so a
// 2-hit shape on a real dex multi-hit move is the move's own doing and never this ability. Dragon
// Darts is the case that gets here: smart targeting suppresses its `-hitcount` line, so it arrives
// looking exactly like a Parental Bond hit pair, and a second hit truncated by the KO it caused lands
// the ratio right inside the window below.
const parentalBondCanApply = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
): boolean => {
  const move = getGenDexForFormat(state.format)?.moves.get(formatId(event.moveName) as never) as {
    multihit?: number | number[];
  };

  return !move?.multihit;
};

const collectParentalBondTriggers = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  contexts: Map<string, DamageEventContext>,
): ParentalBondTrigger[] => events
  .filter((event) => (
    event.eventType !== 'speed'
      && !event.crit
      && event.hitDamages?.length === 2
      && contexts.get(event.id)?.relation === 'attacker'
      && parentalBondCanApply(state, event)
  ))
  .filter((event) => {
    const [first, second] = event.hitDamages;

    if (!first) {
      return false;
    }

    const ratio = second / first;

    return ratio >= ParentalBondSecondHitRatioRange[0] && ratio <= ParentalBondSecondHitRatioRange[1];
  })
  .map((event) => ({ event, context: contexts.get(event.id) }));

const parentalBondModifierClasses = (
  pinnedSlots: Set<'item' | 'ability'>,
): HackmonsModifierClass[] => (pinnedSlots.has('ability') ? [] : [ParentalBondModifier]);

// Unaware ignores the OTHER side's stat stages in what a hit reads -- an attacker's offensive ones when
// the candidate takes the hit, a defender's defensive ones when it deals it -- and is never logged.
// Unmodelled, every hit across a boost (or drop) reads as an outlier, either direction, and drags the
// spread with it (a replayed Dondozo: 16 of 37 hits outliers, all of them across stat stages)
const UnawareModifier: HackmonsModifierClass = {
  id: 'ability-unaware',
  slot: 'ability',
  scope: 'ignores-boosts',
  multiplier: 1,
  representative: 'Unaware',
  examples: ['Unaware'],
};

const otherSideStagesRead = (
  event: HackmonsInferenceEvent,
  context: DamageEventContext,
): boolean => {
  const influence = context?.influence;

  if (context?.relation === 'defender') {
    return influence?.offensivePokemon === 'source'
      && influence.offensiveStats.some((stat) => !!event.attackerBoosts?.[stat]);
  }

  if (context?.relation === 'attacker') {
    return influence?.defensivePokemon === 'target'
      && influence.defensiveStats.some((stat) => !!event.defenderBoosts?.[stat]);
  }

  return false;
};

const collectUnawareTriggers = (
  events: HackmonsInferenceEvent[],
  phaseOneMatches: HackmonsDamageMatch[],
  contexts: Map<string, DamageEventContext>,
): ModifierTrigger[] => events
  .filter((event) => event.eventType !== 'speed')
  .map((event) => ({
    event,
    context: contexts.get(event.id),
    outlier: outlierDirection(phaseOneMatches.find((match) => match?.eventId === event.id)),
  }))
  .filter(({ event, context, outlier }) => !!outlier && otherSideStagesRead(event, context))
  .map(({ event, context, outlier }) => ({
    event,
    context,
    outlier,
    feasibility: {},
  }));

interface TypeChangeTrigger {
  contradictingEventIds: string[];
}

// T4: -ate/Normalize are battle-long ability effects on the candidate (not per-event), so this is a
// single aggregate trigger (mirrors collectSpeedTrigger's shape) rather than a per-event list like T1
const collectTypeChangeTrigger = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  contexts: Map<string, DamageEventContext>,
): TypeChangeTrigger | null => {
  const contradicting = events.filter((event) => (
    event.eventType !== 'speed'
      && !event.crit
      && eventEffectivenessContradicts(state, event, contexts.get(event.id))
  ));

  return contradicting.length ? { contradictingEventIds: contradicting.map((event) => event.id) } : null;
};

// scope/type derivation (§4 Group 4): the changed type is DERIVED, not guessed -- a candidate class
// survives only if it makes EVERY observed effectiveness line this attacker produced consistent,
// including events it doesn't retype (so a contradiction it can't explain, e.g. an unmodelled
// mechanic, blocks it rather than getting rubber-stamped). Multiple survivors are a genuine tie (e.g.
// a pure Dragon defender can't distinguish Ice from Fairy) -- adopted via the same best-of ranking
// every other group uses, same as the rest of this file's ties
const typeChangeModifierClasses = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  contexts: Map<string, DamageEventContext>,
  pinnedSlots: Set<'item' | 'ability'>,
): HackmonsModifierClass[] => {
  if (pinnedSlots.has('ability')) {
    return [];
  }

  const evidence = events
    .filter((event) => (
      event.eventType !== 'speed' && !event.crit && contexts.get(event.id)?.relation === 'attacker' && !!event.effectiveness
    ))
    .map((event) => ({ event, typeContext: resolveEventTypeContext(state, event, contexts.get(event.id)) }))
    .filter(({ typeContext }) => !!typeContext);

  const explainsAll = (
    changedType: Showdown.TypeName,
    normalize: boolean,
  ): boolean => evidence.some(({ typeContext }) => (
    typeUnderAbility(typeContext, changedType, normalize) !== typeContext.naturalType
  )) && evidence.every(({ event, typeContext }) => (
    expectedEffectiveness(state, typeContext, typeUnderAbility(typeContext, changedType, normalize)) === event.effectiveness
  ));

  const classes = (Object.keys(AteModifierByType) as Showdown.TypeName[])
    .filter((changedType) => explainsAll(changedType, false))
    .map((changedType) => AteModifierByType[changedType]);

  if (explainsAll('Normal', true)) {
    classes.push(NormalizeModifier);
  }

  return classes;
};

const evaluatePublishedMatches = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  candidate: SpreadCandidate,
  contexts: Map<string, DamageEventContext>,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
): HackmonsDamageMatch[] => {
  // eslint-disable-next-line no-use-before-define
  const selectedEvents = selectScoringEvents(state, events, candidatePokemon, contexts);
  const candidateSpreadStats = calcPokemonSpreadStats(state.format, {
    ...candidatePokemon,
    nature: candidate.nature,
    ivs: candidate.ivs,
    evs: candidate.evs,
  });

  return selectedEvents
  .filter((event) => event.eventType !== 'speed')
  .map((event) => {
    const context = contexts.get(event.id) || resolveDamageEventContext(state, event, candidatePokemon);
    const match = evaluateCandidateEvent(
      state,
      event,
      candidatePokemon,
      candidate.nature,
      candidate.ivs,
      candidate.evs,
      candidateSpreadStats,
      context,
      rollCache,
      modifierOverride,
    );

    return { ...match, outlier: outlierDirection(match) };
  });
};

// the fallback that keeps every outlier explained: what a hit that no class survives for NEEDED, and
// which known items/abilities would supply that on THIS hit (its type, category, flags, power,
// effectiveness, crit, HP, stages). A window, not a point -- [observed / max roll, observed / min roll]
interface OutlierSuspect {
  name: string;
  relation: 'attacker' | 'defender';
  // the damage multiplier it applies to this hit, or null when it doesn't touch it
  factor: (hit: OutlierSuspectHit) => number | null;
}

interface OutlierSuspectHit {
  event: HackmonsInferenceEvent;
  context: DamageEventContext;
  move: {
    type?: Showdown.TypeName;
    category?: Showdown.MoveCategory;
    basePower?: number;
    flags?: Record<string, unknown>;
    secondaries?: readonly unknown[];
    recoil?: number[];
    hasCrashDamage?: boolean;
  };
}

const stageMultiplier = (stage = 0): number => (stage >= 0 ? (2 + stage) / 2 : 2 / (2 - stage));
const physicalHit = ({ move }: OutlierSuspectHit) => move.category === 'Physical';
const specialHit = ({ move }: OutlierSuspectHit) => move.category === 'Special';
const flagged = (flag: string) => ({ move }: OutlierSuspectHit) => !!move.flags?.[flag];
const when = (test: (hit: OutlierSuspectHit) => boolean, factor: number) => (hit: OutlierSuspectHit) => (test(hit) ? factor : null);

const OutlierSuspects: OutlierSuspect[] = [
  // the inferred mon dealt the hit
  { name: 'Huge Power / Pure Power', relation: 'attacker', factor: when((hit) => physicalHit(hit) && hit.context.influence.offensiveStat === 'atk', 2) },
  { name: 'Choice Band / Gorilla Tactics / Hustle', relation: 'attacker', factor: when((hit) => physicalHit(hit) && hit.context.influence.offensiveStat === 'atk', 1.5) },
  { name: 'Choice Specs', relation: 'attacker', factor: when(specialHit, 1.5) },
  { name: 'Life Orb', relation: 'attacker', factor: () => 1.3 },
  { name: 'Muscle Band', relation: 'attacker', factor: when(physicalHit, 1.1) },
  { name: 'Wise Glasses', relation: 'attacker', factor: when(specialHit, 1.1) },
  { name: 'Expert Belt', relation: 'attacker', factor: when(({ event }) => event.effectiveness === 'super', 1.2) },
  { name: 'Tinted Lens', relation: 'attacker', factor: when(({ event }) => event.effectiveness === 'resisted', 2) },
  { name: 'Sniper', relation: 'attacker', factor: when(({ event }) => !!event.crit, 1.5) },
  { name: 'Technician', relation: 'attacker', factor: when(({ move }) => !!move.basePower && move.basePower <= 60, 1.5) },
  { name: 'Sheer Force', relation: 'attacker', factor: when(({ move }) => !!move.secondaries?.length, 1.3) },
  { name: 'Tough Claws', relation: 'attacker', factor: when(flagged('contact'), 1.3) },
  { name: 'Iron Fist', relation: 'attacker', factor: when(flagged('punch'), 1.2) },
  { name: 'Punching Glove', relation: 'attacker', factor: when(flagged('punch'), 1.1) },
  { name: 'Strong Jaw', relation: 'attacker', factor: when(flagged('bite'), 1.5) },
  { name: 'Mega Launcher', relation: 'attacker', factor: when(flagged('pulse'), 1.5) },
  { name: 'Sharpness', relation: 'attacker', factor: when(flagged('slicing'), 1.5) },
  { name: 'Punk Rock', relation: 'attacker', factor: when(flagged('sound'), 1.3) },
  { name: 'Reckless', relation: 'attacker', factor: when(({ move }) => !!move.recoil || !!move.hasCrashDamage, 1.2) },
  { name: 'Guts', relation: 'attacker', factor: when((hit) => physicalHit(hit) && !!hit.event.attackerStatus, 1.5) },
  { name: 'Parental Bond', relation: 'attacker', factor: when(({ event }) => (event.hits || 1) === 1, 1.25) },
  { name: 'Analytic', relation: 'attacker', factor: when(({ event }) => event.attackerMovedLast === true, 1.3) },
  { name: 'Supreme Overlord', relation: 'attacker', factor: when(({ event }) => (event.attackerFaintCount || 0) > 0, 1 + (0.1 * 5)) },
  { name: 'Fur Coat (Body Press)', relation: 'attacker', factor: when(({ context }) => context.influence.offensiveStat === 'def', 2) },
  { name: 'Eviolite (Body Press)', relation: 'attacker', factor: when(({ context }) => context.influence.offensiveStat === 'def', 1.5) },
  { name: 'a type-boosting item (Silk Scarf, Charcoal, ...)', relation: 'attacker', factor: when(({ move }) => !!move.type, 1.2) },
  { name: 'Adaptability', relation: 'attacker', factor: () => 2 / 1.5 },
  { name: 'Water Bubble', relation: 'attacker', factor: when(({ move }) => move.type === 'Water', 2) },
  { name: 'Slow Start / Defeatist', relation: 'attacker', factor: when(physicalHit, 0.5) },
  { name: 'Defeatist', relation: 'attacker', factor: when(specialHit, 0.5) },
  {
    name: 'Unaware (ignores the target\'s stages)',
    relation: 'attacker',
    factor: ({ event, context }) => {
      const stage = event.defenderBoosts?.[context.influence.defensiveStat as Showdown.StatNameNoHp] || 0;

      return stage ? stageMultiplier(stage) : null;
    },
  },

  // the inferred mon took the hit
  { name: 'Fur Coat', relation: 'defender', factor: when(physicalHit, 0.5) },
  { name: 'Ice Scales', relation: 'defender', factor: when(specialHit, 0.5) },
  { name: 'Multiscale / Shadow Shield', relation: 'defender', factor: when(({ event }) => event.startHp === event.maxHp, 0.5) },
  { name: 'Filter / Solid Rock / Prism Armor', relation: 'defender', factor: when(({ event }) => event.effectiveness === 'super', 0.75) },
  { name: 'Thick Fat', relation: 'defender', factor: when(({ move }) => ['Fire', 'Ice'].includes(move.type), 0.5) },
  { name: 'Heatproof / Water Bubble', relation: 'defender', factor: when(({ move }) => move.type === 'Fire', 0.5) },
  { name: 'Purifying Salt', relation: 'defender', factor: when(({ move }) => move.type === 'Ghost', 0.5) },
  { name: 'Fluffy', relation: 'defender', factor: (hit) => (hit.move.type === 'Fire' ? 2 : flagged('contact')(hit) ? 0.5 : null) },
  { name: 'Punk Rock', relation: 'defender', factor: when(flagged('sound'), 0.5) },
  { name: 'Assault Vest', relation: 'defender', factor: when(specialHit, 2 / 3) },
  { name: 'Eviolite', relation: 'defender', factor: () => 2 / 3 },
  { name: 'Marvel Scale', relation: 'defender', factor: when((hit) => physicalHit(hit) && !!hit.event.defenderStatus, 2 / 3) },
  { name: 'Dry Skin', relation: 'defender', factor: when(({ move }) => move.type === 'Fire', 1.25) },
  {
    name: 'Unaware (ignores the attacker\'s stages)',
    relation: 'defender',
    factor: ({ event, context }) => {
      const stage = event.attackerBoosts?.[context.influence.offensiveStat as Showdown.StatNameNoHp] || 0;

      return stage ? 1 / stageMultiplier(stage) : null;
    },
  },
];

const describeUnexplainedOutlier = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  match: HackmonsDamageMatch,
  context: DamageEventContext,
  feasibility: HackmonsExtremalFeasibility,
): HackmonsUnexplainedOutlier => {
  // what ANY spread can reach (the extremes and the published one), not just the published spread's
  // rolls: a multiplier explains the hit if it does so with some spread
  const ranges = [match.rollRange, feasibility?.high?.rollRange, feasibility?.low?.rollRange].filter(Boolean);
  const minRoll = Math.min(...ranges.map(([low]) => low));
  const maxRoll = Math.max(...ranges.map(([, high]) => high));
  const observed = match.observedDamage || 0;
  const round = (value: number) => Math.round(value * 100) / 100;
  // a KO'd defender's observed damage is only a lower bound, so it needs at least this much, no upper end
  const neededMultiplier: [number, number | null] = [
    round(observed / Math.max(1, maxRoll)),
    match.censored ? null : round(observed / Math.max(1, minRoll)),
  ];
  const move = (getGenDexForFormat(state.format)?.moves.get(formatId(context?.moveName || event.moveName) as never) || {}) as OutlierSuspectHit['move'];
  const hit: OutlierSuspectHit = { event, context, move };
  // a little slack for rounding (percent HP, a multiplier chained into the roll)
  const fits = (factor: number) => factor >= neededMultiplier[0] * 0.97
    && (neededMultiplier[1] === null || factor <= neededMultiplier[1] * 1.03);
  // the hit alone fits SOME spread: what's off is the spread the other hits pull it to -- an effect on
  // THEM (often a second one, beside a class already in play), not a missing multiplier on this hit
  const reachableAlone = fits(1);

  return {
    eventId: match.eventId,
    turn: match.turn,
    moveName: match.moveName,
    outlier: match.outlier,
    relation: context?.relation === 'defender' ? 'defender' : 'attacker',
    observedDamage: observed,
    rollRange: match.rollRange,
    neededMultiplier,
    reachableAlone,
    suspects: context?.relation && !reachableAlone ? OutlierSuspects
      .filter((suspect) => suspect.relation === context.relation)
      .filter((suspect) => {
        const factor = suspect.factor(hit);

        return typeof factor === 'number' && fits(factor);
      })
      .map((suspect) => suspect.name) : [],
  };
};

const searchModifierHypotheses = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  phaseOneMatches: HackmonsDamageMatch[],
  phaseOneContexts: Map<string, DamageEventContext>,
  triggers: ModifierTrigger[],
  jointConflictTriggers: JointConflictTrigger[],
  parentalBondTriggers: ParentalBondTrigger[],
  typeChangeTrigger: TypeChangeTrigger | null,
  unawareTriggers: ModifierTrigger[],
  rollCache?: RollCache,
  phaseOneBest?: SpreadCandidate,
): { adopted?: ModifierSearchResult; possible: HackmonsInferredModifier[]; } => {
  if (!triggers.length && !jointConflictTriggers.length && !parentalBondTriggers.length && !typeChangeTrigger && !unawareTriggers.length) {
    return { possible: [] };
  }

  const pinnedSlots = computePinnedSlots(candidatePokemon, events, phaseOneContexts);

  const hypotheses = new Map<string, HackmonsModifierClass>();

  // audit fold F4: computed once here (rather than re-running eventEffectivenessContradicts() per
  // trigger inside modifierClassesForTrigger()) and reused below for typeChangeContradictingEvents too
  const contradictingEventIds = new Set(typeChangeTrigger?.contradictingEventIds || []);

  triggers.forEach((trigger) => {
    modifierClassesForTrigger(state, trigger, pinnedSlots, contradictingEventIds)
      .forEach((modifier) => hypotheses.set(modifier.id, modifier));
  });

  // Usually Multiscale represents both abilities. Only a hit that can bypass Multiscale
  // can distinguish it from Shadow Shield, even if that hit was already in range.
  if (hypotheses.has('ability-full-hp-taken-0.5') && detectGenFromFormat(state.format) >= 7 && events.some((event) => {
    const context = phaseOneContexts.get(event.id);

    if (context?.relation !== 'defender' || !event.maxHp || event.startHp !== event.maxHp) {
      return false;
    }

    const ability = event.attackerSnapshot?.revealedAbility || context.attackerMatch?.pokemon?.ability;

    return ['moldbreaker', 'teravolt', 'turboblaze'].includes(formatId(ability))
      || AbilityIgnoringMoves.has(formatId(context.moveName));
  })) {
    hypotheses.set('ability-shadow-shield', modifierById('ability-shadow-shield'));
  }

  // T2 (Group 3, scoped): scope-selection classes are screened/adopted through the SAME pipeline as
  // T1's global classes below -- A2's collateral check is what discriminates a correctly-scoped
  // hypothesis from an incorrectly-global one, not the trigger source
  jointConflictTriggers.forEach((trigger) => {
    jointConflictModifierClasses(state, candidatePokemon, trigger, pinnedSlots)
      .forEach((modifier) => hypotheses.set(modifier.id, modifier));
  });

  // Parental Bond: direct hit-shape evidence, not outlier-magnitude based -- proposed whenever the
  // trigger fires at all, independent of whether phase 1 flagged anything as an outlier
  if (parentalBondTriggers.length) {
    parentalBondModifierClasses(pinnedSlots)
      .forEach((modifier) => hypotheses.set(modifier.id, modifier));
  }

  if (unawareTriggers.length && !pinnedSlots.has('ability')) {
    hypotheses.set(UnawareModifier.id, UnawareModifier);
  }

  // Group 4 (-ate/Normalize): the changed type is derived from every attacker-side event this mon
  // produced, not just the trigger's own contradicting ones -- see typeChangeModifierClasses()
  if (typeChangeTrigger) {
    typeChangeModifierClasses(state, events, phaseOneContexts, pinnedSlots)
      .forEach((modifier) => hypotheses.set(modifier.id, modifier));
  }

  if (!hypotheses.size) {
    return { possible: [] };
  }

  const endTimer = runtimer(lSearchModifiers.scope, lSearchModifiers);

  const typeChangeContradictingEvents = [...contradictingEventIds]
    .map((id) => ({ event: events.find((event) => event.id === id), context: phaseOneContexts.get(id) }))
    .filter(({ event }) => !!event);

  const allTriggers: ModifierTrigger[] = [
    ...triggers,
    ...unawareTriggers.filter((trigger) => !triggers.some(({ event }) => event.id === trigger.event.id)),
    ...jointConflictTriggers.flatMap((trigger) => trigger.outlierEvents.map(({ event, context }) => ({
      event,
      context,
      outlier: trigger.direction,
      feasibility: {} as HackmonsExtremalFeasibility,
    }))),
    ...parentalBondTriggers.map(({ event, context }) => ({
      event,
      context,
      outlier: 'too-high' as HackmonsDamageOutlier,
      feasibility: {} as HackmonsExtremalFeasibility,
    })),
    ...typeChangeContradictingEvents.map(({ event, context }) => ({
      event,
      context,
      outlier: 'too-high' as HackmonsDamageOutlier,
      feasibility: {} as HackmonsExtremalFeasibility,
    })),
  ];
  // One hit can trigger both the individual outlier and joint-fit searches.
  const triggerIds = new Set(allTriggers.map(({ event }) => event.id));
  const supportingEventIds = (matches: HackmonsDamageMatch[]) => matches
    .filter((match) => triggerIds.has(match?.eventId) && isInRangeMatch(match))
    .map((match) => match.eventId);

  const phaseOneInRangeIds = new Set(phaseOneMatches.filter(isInRangeMatch).map((match) => match.eventId));
  const phaseOneOutlierIds = new Set(phaseOneMatches.filter((match) => !!match?.outlier).map((match) => match.eventId));
  const evaluated: ModifierSearchResult[] = [];
  const possible: HackmonsInferredModifier[] = [];
  // classes that explained SOME outliers on their own, adopted or not -- the pool for pairs
  const partial: HackmonsModifierClass[] = [];

  // disqualifying evidence (extension, §11): computed once per mon rather than per-hypothesis, since
  // both are per-mon facts (not tied to any one event's support)
  const recoilDisqualifiesLifeOrb = !candidateRecoilObserved(events, phaseOneContexts);
  const choiceLockDisqualified = hasChoiceLockViolation(events, phaseOneContexts);

  [...hypotheses.values()].forEach((modifier) => {
    if (disqualifiedByEvidence(modifier, choiceLockDisqualified, recoilDisqualifiesLifeOrb)) {
      return;
    }

    const modifierOverride = modifierOverrideFromClass(modifier);
    // eslint-disable-next-line no-use-before-define
    const candidates = searchBestCandidates(state, events, candidatePokemon, rollCache, modifierOverride, phaseOneBest);
    let [candidate] = candidates;

    if (!candidate) {
      return;
    }

    let matches = evaluatePublishedMatches(
      state,
      events,
      candidatePokemon,
      candidate,
      phaseOneContexts,
      rollCache,
      modifierOverride,
    );
    let supportIds = supportingEventIds(matches);
    // A warm start can get stuck in a nature that fits the defensive hits but caps the offense
    // below the boosted roll. Retry with a boosting nature held fixed while fitting the other stats.
    const analyticTrigger = modifier.id === 'ability-analytic' && !supportIds.length && triggers.find(({ event, context, outlier }) => (
      outlier === 'too-high' && context.relation === 'attacker' && event.attackerMovedLast === true
        && ['atk', 'spa'].includes(context.influence.offensiveStat)
    ));
    if (analyticTrigger) {
      const stat = analyticTrigger.context.influence.offensiveStat as 'atk' | 'spa';
      const high = extremalSpread(state.format, [stat], 'high');
      // eslint-disable-next-line no-use-before-define
      const [retry] = searchBestCandidates(state, events, candidatePokemon, rollCache, modifierOverride, {
        ...candidate,
        ivs: { ...candidate.ivs, [stat]: high.ivs[stat] },
        evs: { ...candidate.evs, [stat]: high.evs[stat] },
      }, high.nature);
      const retryMatches = evaluatePublishedMatches(state, events, candidatePokemon, retry, phaseOneContexts, rollCache, modifierOverride);
      const retrySupport = supportingEventIds(retryMatches);

      if (retrySupport.length) {
        candidate = retry;
        matches = retryMatches;
        supportIds = retrySupport;
      }
    }
    const collateral = matches.some((match) => phaseOneInRangeIds.has(match?.eventId) && !!match?.outlier);
    const remainingOutliers = matches.filter((match) => !!match?.outlier).length;
    const eliminatedOutliers = [...phaseOneOutlierIds].filter((id) => supportIds.includes(id)).length;
    const relation = allTriggers.find((trigger) => supportIds.includes(trigger.event.id))?.context.relation || allTriggers[0]?.context.relation;
    const inferredModifier: HackmonsInferredModifier = {
      modifier,
      adopted: false,
      relation,
      supportingEventIds: supportIds,
      candidateSpread: { nature: candidate.nature, ivs: candidate.ivs, evs: candidate.evs },
      candidateMatches: matches,
      selection: modifierSelectionFromOverride(modifierOverride),
    };

    // A1 (feasibility-only adoption) assumes outlier-magnitude evidence -- `directEvidence` classes
    // (Parental Bond's hit-SHAPE, Group 4's effectiveness-CONTRADICTION) are direct and don't need a
    // magnitude outlier to already exist (the shape/contradiction is proof on its own). Audit fold F1:
    // replaces the old hardcoded id checks against 'ability-parental-bond'/'TypeChangeModifierIds'.
    const requiresEliminatedOutlier = !modifier.directEvidence;

    if (supportIds.length) {
      partial.push(modifier);
    }

    if (!supportIds.length || collateral || (requiresEliminatedOutlier && !eliminatedOutliers)) {
      return;
    }

    if (supportIds.length < 2) {
      possible.push(inferredModifier);
      return;
    }

    evaluated.push({
      candidate,
      matches,
      inferredModifier: {
        ...inferredModifier,
        adopted: true,
      },
      remainingOutliers,
      score: candidate.score,
    });
  });

  const bySupport = (a: ModifierSearchResult, b: ModifierSearchResult) => (
    a.remainingOutliers - b.remainingOutliers
      || b.inferredModifier.supportingEventIds.length - a.inferredModifier.supportingEventIds.length
      || b.score - a.score
  );
  let adopted = evaluated.sort(bySupport)[0];

  // two hidden effects at once (a Parental Bond + Silk Scarf Kangaskhan): each class alone explains some
  // outliers but breaks the hits the other explains, so no single one is adopted, or the adopted one
  // leaves outliers. Pairs across the two slots, from classes that explained something on their own --
  // held to the same screen, and only taken when they leave fewer outliers than the best single
  if (!adopted || adopted.remainingOutliers) {
    const pairs: [HackmonsModifierClass, HackmonsModifierClass][] = [];
    const pairUp = (first: HackmonsModifierClass, second: HackmonsModifierClass) => {
      if (first.slot !== second.slot && !pairs.some((pair) => pair.includes(first) && pair.includes(second))) {
        pairs.push(first.slot === 'ability' ? [first, second] : [second, first]);
      }
    };

    if (adopted) {
      // the outliers the adopted class leaves only show their shape once it's in play (Huge Power fits
      // the Earthquakes, the Slams stay high -- a Normal-scoped boost on top): their classes, from the
      // adopted matches, each paired with it
      const [adoptedClass] = adoptedClasses(adopted);
      const remaining = adopted.matches.filter((match) => !!match?.outlier);

      [
        ...collectJointConflictTriggers(events, adopted.matches, phaseOneContexts)
          .flatMap((trigger) => jointConflictModifierClasses(state, candidatePokemon, trigger, pinnedSlots)),
        ...remaining.flatMap((match) => {
          const event = events.find((candidateEvent) => candidateEvent.id === match.eventId);
          const context = phaseOneContexts.get(match.eventId);
          // its own move type's boosters too, even where a same-type hit fits (a roll at the top of its
          // range) -- the pair's collateral screen is what decides
          const type = event && context?.relation === 'attacker' && match.outlier === 'too-high'
            ? getMoveData(state, event)?.type
            : null;

          return event && context?.relation ? [
            ...modifierClassesForTrigger(state, {
              event,
              context,
              outlier: match.outlier,
              feasibility: {},
            }, pinnedSlots, contradictingEventIds),
            ...(type && !pinnedSlots.has('item') && TypeBoostItemByType[type] ? [itemTypeBoostClass(type)] : []),
            ...(type && !pinnedSlots.has('ability') && TypeBoostAbilityByType[type] ? [abilityTypeBoostClass(type)] : []),
          ] : [];
        }),
        ...partial,
      ].forEach((second) => pairUp(adoptedClass, second));
    } else {
      partial.forEach((first, index) => partial.slice(index + 1).forEach((second) => pairUp(first, second)));
    }

    const pairResults = pairs.slice(0, 6).map(([first, second]): ModifierSearchResult => {
      const modifierOverride = mergeModifierOverrides(modifierOverrideFromClass(first), modifierOverrideFromClass(second));
      // eslint-disable-next-line no-use-before-define
      const [candidate] = searchBestCandidates(state, events, candidatePokemon, rollCache, modifierOverride, phaseOneBest);

      if (!candidate) {
        return null;
      }

      const matches = evaluatePublishedMatches(state, events, candidatePokemon, candidate, phaseOneContexts, rollCache, modifierOverride);
      const supportIds = supportingEventIds(matches);
      const collateral = matches.some((match) => phaseOneInRangeIds.has(match?.eventId) && !!match?.outlier);
      const eliminatedOutliers = [...phaseOneOutlierIds].filter((id) => supportIds.includes(id)).length;

      if (collateral || !eliminatedOutliers || supportIds.length < 2) {
        return null;
      }

      const relation = allTriggers.find((trigger) => supportIds.includes(trigger.event.id))?.context.relation;
      const shared = {
        adopted: true,
        relation,
        supportingEventIds: supportIds,
        candidateSpread: { nature: candidate.nature, ivs: candidate.ivs, evs: candidate.evs },
        candidateMatches: matches,
        // applying either applies both
        selection: modifierSelectionFromOverride(modifierOverride),
      };

      return {
        candidate,
        matches,
        inferredModifier: { ...shared, modifier: first },
        companion: { ...shared, modifier: second },
        remainingOutliers: matches.filter((match) => !!match?.outlier).length,
        score: candidate.score,
      };
    }).filter(Boolean).sort(bySupport);

    if (pairResults[0] && pairResults[0].remainingOutliers < (adopted?.remainingOutliers ?? phaseOneOutlierIds.size)) {
      [adopted] = pairResults;
    }
  }

  endTimer('searchModifierHypotheses() ->', hypotheses.size, 'hypotheses searched, adopted:', adoptedClasses(adopted).map((modifier) => modifier.id).join('+') || '(none)');

  return { adopted, possible: adopted ? [] : possible };
};

interface SpeedTrigger {
  // 'faster' -- the candidate is observed outrunning something even its fastest possible spread
  // couldn't reach (Scarf-class boost); 'slower' -- observed being outrun by something even its
  // slowest possible spread should have beaten (Iron Ball-class reduction)
  direction: 'faster' | 'slower';
  contributingEventIds: string[];
}

// T3: the tightest speed-order evidence is unsatisfiable at the candidate's own extremal Spe spread
// -- checked directly against evaluateCandidateSpeedEvent() rather than describeSpeedBound()'s
// human-readable bound, since that's the same one-sided-violation check the search itself uses
const collectSpeedTrigger = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  speedContexts: Map<string, SpeedEventContext>,
): SpeedTrigger | null => {
  const speedEvents = events.filter((event) => (
    event.eventType === 'speed' && !event.speedOrderSuppressed && !eventHasPriorityMismatch(state, event)
  ));

  if (!speedEvents.length) {
    return null;
  }

  const high = extremalSpread(state.format, ['spe'], 'high');
  const low = extremalSpread(state.format, ['spe'], 'low');
  const highSpreadStats = calcPokemonSpreadStats(state.format, {
    ...candidatePokemon,
    nature: high.nature,
    ivs: high.ivs,
    evs: high.evs,
  });
  const lowSpreadStats = calcPokemonSpreadStats(state.format, {
    ...candidatePokemon,
    nature: low.nature,
    ivs: low.ivs,
    evs: low.evs,
  });

  const fasterInfeasible = speedEvents.filter((event) => {
    const context = speedContexts.get(event.id);

    return context?.relation === 'attacker'
      && evaluateCandidateSpeedEvent(event, context.swappedSpeeds ? lowSpreadStats : highSpreadStats, context) > 0;
  });

  if (fasterInfeasible.length) {
    return { direction: 'faster', contributingEventIds: fasterInfeasible.map((event) => event.id) };
  }

  const slowerInfeasible = speedEvents.filter((event) => {
    const context = speedContexts.get(event.id);

    return context?.relation === 'defender'
      && evaluateCandidateSpeedEvent(event, context.swappedSpeeds ? highSpreadStats : lowSpreadStats, context) > 0;
  });

  if (slowerInfeasible.length) {
    return { direction: 'slower', contributingEventIds: slowerInfeasible.map((event) => event.id) };
  }

  return null;
};

// a conditional class is only worth a search when its condition held on a pair it has to explain
const speedModifierClassesForTrigger = (
  trigger: SpeedTrigger,
  pinnedSlots: Set<'item' | 'ability'>,
  events: HackmonsInferenceEvent[],
  speedContexts: Map<string, SpeedEventContext>,
): HackmonsModifierClass[] => [
  ...(trigger.direction === 'faster' ? ['item-spe-1.5'] : ['item-spe-0.5', 'ability-spe-0.5']).map(modifierById),
  ...(trigger.direction === 'faster' ? ModifierCatalog.filter((modifier) => modifier.conditionalSpeed).filter((modifier) => (
    trigger.contributingEventIds.some((id) => {
      const event = events.find((candidateEvent) => candidateEvent.id === id);
      const context = speedContexts.get(id);

      return !!event && context?.relation === 'attacker' && !context.candidateAbilitySuppressed && knownAbilitySpeedMultiplier(
        { ...context.candidateAtEvent, ability: modifier.representative as AbilityName },
        event.field,
        event.attackerStatus,
        event.attackerSnapshot,
        context.gen,
        event.residualEffect,
      ) > 1;
    })
  )) : []),
].filter((modifier) => modifier && !pinnedSlots.has(modifier.slot));

interface SpeedModifierSearchResult {
  candidate: SpreadCandidate;
  inferredModifier: HackmonsInferredModifier;
  score: number;
}

// mirrors searchModifierHypotheses()'s screen-then-adopt shape (A1-A5), specialized for T3: at most
// one speed direction can be contradicted at a time, so there's no multi-trigger merge step, just a
// straight best-of over the 1-2 classes the direction implies
const searchSpeedModifierHypothesis = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  phaseOneMatches: HackmonsDamageMatch[],
  damageContexts: Map<string, DamageEventContext>,
  speedContexts: Map<string, SpeedEventContext>,
  trigger: SpeedTrigger,
  pinnedSlots: Set<'item' | 'ability'>,
  baseOverride: ModifierOverride | undefined,
  rollCache?: RollCache,
  seedCandidate?: SpreadCandidate,
): { adopted?: SpeedModifierSearchResult; possible: HackmonsInferredModifier[]; } => {
  const classes = speedModifierClassesForTrigger(trigger, pinnedSlots, events, speedContexts);

  if (!classes.length) {
    return { possible: [] };
  }

  const speedEvents = events.filter((event) => event.eventType === 'speed' && !event.speedOrderSuppressed);
  const phaseOneInRangeIds = new Set(phaseOneMatches.filter(isInRangeMatch).map((match) => match.eventId));
  const evaluated: SpeedModifierSearchResult[] = [];
  const possible: HackmonsInferredModifier[] = [];
  const choiceLockDisqualified = hasChoiceLockViolation(events, damageContexts);

  classes.forEach((modifier) => {
    if (disqualifiedByEvidence(modifier, choiceLockDisqualified, false)) {
      return;
    }

    const modifierOverride = mergeModifierOverrides(baseOverride, modifierOverrideFromClass(modifier));
    // eslint-disable-next-line no-use-before-define
    const [candidate] = searchBestCandidates(state, events, candidatePokemon, rollCache, modifierOverride, seedCandidate);

    if (!candidate) {
      return;
    }

    const candidateSpreadStats = calcPokemonSpreadStats(state.format, {
      ...candidatePokemon,
      nature: candidate.nature,
      ivs: candidate.ivs,
      evs: candidate.evs,
    });

    // A1/A2: adoption must actually eliminate the contradiction, and must not introduce a NEW
    // speed-bound violation anywhere else
    const remainingSpeedViolations = speedEvents.filter((event) => {
      const context = speedContexts.get(event.id);

      return evaluateCandidateSpeedEvent(event, candidateSpreadStats, context, modifierOverride) > 0;
    }).length;

    if (remainingSpeedViolations) {
      return;
    }

    // A2 (damage side): a speed-dependent move's (Electro Ball/Gyro Ball) roll range shifts with the
    // candidate's now-modified Spe -- reject if that pushes a previously in-range damage event out
    const damageMatches = evaluatePublishedMatches(state, events, candidatePokemon, candidate, damageContexts, rollCache, modifierOverride);
    const collateral = damageMatches.some((match) => phaseOneInRangeIds.has(match?.eventId) && !!match?.outlier);

    if (collateral) {
      return;
    }

    const inferredModifier: HackmonsInferredModifier = {
      modifier,
      adopted: false,
      relation: trigger.direction === 'faster' ? 'attacker' : 'defender',
      supportingEventIds: trigger.contributingEventIds,
      candidateSpread: { nature: candidate.nature, ivs: candidate.ivs, evs: candidate.evs },
      candidateMatches: damageMatches,
      selection: modifierSelectionFromOverride(modifierOverride),
    };

    // A3: support threshold -- v1 has no speed-side corroboration source, so require >= 2 raw events
    if (trigger.contributingEventIds.length < 2) {
      possible.push(inferredModifier);
      return;
    }

    evaluated.push({
      candidate,
      inferredModifier: { ...inferredModifier, adopted: true },
      score: candidate.score,
    });
  });

  // A4: parsimony -- fewest/simplest modifier wins on a tie
  const adopted = evaluated.sort((a, b) => b.score - a.score)[0];

  return { adopted, possible: adopted ? [] : possible };
};

const eventSnapshotSignature = (
  event: HackmonsInferenceEvent,
): string => JSON.stringify({
  field: event.field,
  attacker: event.attackerSnapshot,
  defender: event.defenderSnapshot,
});

// confidence reflects how much observed damage the estimate actually reproduces (i.e. how many
// distinct damage events fall within the modeled roll range), not the separation between two nearly
// identical candidate spreads (which is ~0 and would pin confidence to 'low' forever)
const confidenceFromMatches = (
  matches: HackmonsDamageMatch[],
): HackmonsInferenceState['estimate']['confidence'] => {
  const inRange = matches.filter(isInRangeMatch).length;

  if (inRange >= 3) {
    return 'high';
  }

  if (inRange >= 2) {
    return 'medium';
  }

  return 'low';
};

interface SpreadCandidate {
  nature: Showdown.PokemonNature;
  ivs: Showdown.StatsTable;
  evs: Showdown.StatsTable;
  score: number;
  infeasible: number;
}

type EventRelation = 'attacker' | 'defender' | null;
type SearchStat = Showdown.StatNameNoHp | 'hp';

const cloneSpread = (spread: Showdown.StatsTable): Showdown.StatsTable => ({ ...spread });

const candidateKey = (
  candidate: Pick<SpreadCandidate, 'nature' | 'ivs' | 'evs'>,
): string => [
  candidate.nature,
  ...StatNames.map((stat) => candidate.ivs[stat]),
  ...StatNames.map((stat) => candidate.evs[stat]),
].join(':');

const scoreSpreadCandidate = (
  state: CalcdexBattleState,
  damageGroups: DamageEventGroup[],
  speedEvents: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  nature: Showdown.PokemonNature,
  ivs: Showdown.StatsTable,
  evs: Showdown.StatsTable,
  speedContexts: Map<string, SpeedEventContext>,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
  spreadKey?: string,
): SpreadCandidate => ({
  nature,
  ivs: cloneSpread(ivs),
  evs: cloneSpread(evs),
  ...scoreCandidate(state, damageGroups, speedEvents, candidatePokemon, nature, ivs, evs, speedContexts, rollCache, modifierOverride, spreadKey),
});

interface ProfileEntry {
  value: number;
  iv: number;
  ev: number;
  score: number;
  infeasible: number;
}

// posterior median of a profile likelihood: `entries` must be sorted ascending by `value` and hold
// one (best-scoring) entry per distinct reachable stat value, so the flat prior below is uniform over
// *stat values* rather than over the IV/EV lattice points that happen to produce them
const profileMedianValue = (
  entries: ProfileEntry[],
): number => {
  const maxScore = Math.max(...entries.map((entry) => entry.score));
  const weights = entries.map((entry) => Math.exp(entry.score - maxScore));
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  let cumulative = 0;

  for (let i = 0; i < entries.length; i++) {
    cumulative += weights[i];

    if (cumulative >= total / 2) {
      return entries[i].value;
    }
  }

  return entries[entries.length - 1].value;
};

const determineSearchStats = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
): SearchStat[] => {
  const stats = new Set<SearchStat>();

  events.forEach((event) => {
    if (event.eventType === 'speed') {
      stats.add('spe');
      return;
    }

    const relation = resolveEventRelation(state, event, candidatePokemon);
    const attacker = findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId)?.pokemon;
    const influence = getMoveInfluence(state, { ...event, moveName: resolveEventMoveName(state, event, attacker) });
    const copied = eventCopiesCandidate(event, relation);

    if (
      copied
        || (relation === 'attacker' && influence.offensivePokemon === 'source')
        || (relation === 'defender' && influence.offensivePokemon === 'target')
    ) {
      influence.offensiveStats.forEach((stat) => stats.add(stat));
    }

    if (
      (copied
        || (relation === 'attacker' && influence.defensivePokemon === 'source')
        || (relation === 'defender' && influence.defensivePokemon === 'target'))
        && influence.defensiveStats.length
    ) {
      stats.add('hp');
      influence.defensiveStats.forEach((stat) => stats.add(stat));
    }

    if (influence.dependsOnSpeed) {
      stats.add('spe');
    }
  });

  return [...stats];
};

const selectScoringEvents = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  damageContexts = new Map<string, DamageEventContext>(),
): HackmonsInferenceEvent[] => {
  const selected = new Map<string, HackmonsInferenceEvent>();

  events.forEach((event) => selected.set(event.id, event));

  const contextGroups = new Set<string>();

  return [...selected.values()]
    .sort((a, b) => a.turn - b.turn)
    .filter((event) => {
      if (event.eventType === 'speed') {
        return true;
      }

      const context = damageContexts.get(event.id) || resolveDamageEventContext(state, event, candidatePokemon);

      if (contextGroups.has(context.signature)) {
        return true;
      }

      if (contextGroups.size >= MaxDamageContextGroups) {
        return false;
      }

      contextGroups.add(context.signature);

      return true;
    });
};

const damageEventGroupKey = (
  state: CalcdexBattleState,
  event: HackmonsInferenceEvent,
  context: DamageEventContext,
): string => JSON.stringify({
  context: context.signature,
  observed: normalizeObservedDamage(state, event.damage || 0, event.maxHp),
  ko: eventDamageCensored(event),
  startHp: event.maxHp === 100 ? event.startHp : undefined,
});

const groupDamageEvents = (
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  damageContexts: Map<string, DamageEventContext>,
): DamageEventGroup[] => {
  const groups = new Map<string, DamageEventGroup>();

  events
    .filter((event) => event.eventType !== 'speed')
    .forEach((event) => {
      const context = damageContexts.get(event.id) || resolveDamageEventContext(state, event, candidatePokemon);
      const key = damageEventGroupKey(state, event, context);
      const existing = groups.get(key);

      if (existing) {
        existing.count += 1;
        return;
      }

      groups.set(key, { event, context, count: 1 });
    });

  return [...groups.values()];
};

function searchBestCandidates(
  state: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  candidatePokemon: CalcdexPokemon,
  rollCache?: RollCache,
  modifierOverride?: ModifierOverride,
  // warm-start: seed the descent from a nearby known-good candidate (e.g. phase 1's winner) instead of
  // the blank neutral spread -- every pass still sweeps the full IV/EV/nature grid per stat (see below),
  // so this only changes the starting point of an otherwise-unchanged exhaustive search, not its breadth.
  // Perf audit remedy #2 (dropping to 1 coarse pass when seeded) was tried and reverted: the `hustle`
  // scenario converged to a different, wrong hypothesis (`item-atk-1.1` over the intended
  // `ability-atk-1.5`) with only 1 pass, so a modifier's true optimum isn't reliably a local
  // perturbation of phase 1's winner -- this remedy needs a correctness-preserving redesign (e.g. an
  // event-affectedness check backed by @smogon/calc itself, not a pass-count guess) before it's safe.
  seed?: SpreadCandidate,
  fixedNature?: Showdown.PokemonNature,
): SpreadCandidate[] {
  const endTimer = runtimer(lSearchCandidates.scope, lSearchCandidates);
  const scoringEvents = selectScoringEvents(state, events, candidatePokemon);
  const searchStats = determineSearchStats(state, scoringEvents, candidatePokemon);

  // event-level lookups/dex data are invariant across the entire search (only nature/IVs/EVs change
  // between candidates), so they're resolved once here rather than on every per-candidate
  // evaluateCandidateEvent()/evaluateCandidateSpeedEvent() call below
  const damageContexts = new Map<string, DamageEventContext>();
  const speedContexts = new Map<string, SpeedEventContext>();

  scoringEvents.forEach((event) => {
    if (event.eventType === 'speed') {
      speedContexts.set(event.id, resolveSpeedEventContext(state, event, candidatePokemon));
    } else {
      damageContexts.set(event.id, resolveDamageEventContext(state, event, candidatePokemon));
    }
  });

  const damageGroups = groupDamageEvents(state, scoringEvents, candidatePokemon, damageContexts);
  const speedEvents = scoringEvents.filter((event) => event.eventType === 'speed');

  const score = (
    nature: Showdown.PokemonNature,
    ivs: Showdown.StatsTable,
    evs: Showdown.StatsTable,
    spreadKey?: string,
  ): SpreadCandidate => scoreSpreadCandidate(
    state,
    damageGroups,
    speedEvents,
    candidatePokemon,
    nature,
    ivs,
    evs,
    speedContexts,
    rollCache,
    modifierOverride,
    spreadKey,
  );

  const baseIvs = seed ? cloneSpread(seed.ivs) : blankSpread(DefaultIv);
  const baseEvs = seed ? cloneSpread(seed.evs) : blankSpread(DefaultEv);
  const baseNature = fixedNature || seed?.nature || NeutralNature;
  const natures = fixedNature ? [fixedNature] : PokemonNatures;

  let best = score(baseNature, baseIvs, baseEvs);

  const seen = new Map<string, SpreadCandidate>();
  let exhausted = false;
  const remember = (
    nature: Showdown.PokemonNature,
    ivs: Showdown.StatsTable,
    evs: Showdown.StatsTable,
  ) => {
    if (seen.size >= MaxCandidateCount) {
      // Preserve the final score that the previous score-then-cap-check ordering performed before
      // terminating this traversal.
      score(nature, ivs, evs);
      exhausted = true;
      return;
    }

    const key = candidateKey({ nature, ivs, evs });

    if (seen.has(key)) {
      return;
    }

    const candidate = score(nature, ivs, evs, key);

    seen.set(key, candidate);

    if (candidate.score > best.score) {
      best = candidate;
    }
  };

  seen.set(candidateKey(best), best);

  natures.forEach((nature) => remember(nature, best.ivs, best.evs));

  for (let pass = 0; pass < 3 && !exhausted; pass++) {
    for (const stat of searchStats) {
      for (const iv of CandidateIvs) {
        for (const ev of CoordinateCandidateEvs) {
          if (exhausted) {
            break;
          }

          remember(best.nature, { ...best.ivs, [stat]: iv }, { ...best.evs, [stat]: ev });
        }
      }

      for (const nature of natures) {
        remember(nature, best.ivs, best.evs);
      }
    }
  }

  const coarseBest = best;
  let refinedBest = coarseBest;

  for (let pass = 0; pass < 2 && !exhausted; pass++) {
    for (const stat of searchStats) {
      const currentEv = refinedBest.evs[stat] ?? DefaultEv;
      const minEv = Math.max(0, currentEv - 24);
      const maxEv = Math.min(252, currentEv + 24);

      for (const iv of CandidateIvs) {
        // step by 4 EVs: a stat only changes every 4 EVs (Math.floor(ev / 4)), so this covers every
        // distinct stat value in the +/-24 window without re-scoring identical spreads
        for (let ev = minEv; ev <= maxEv; ev += 4) {
          if (exhausted) {
            break;
          }

          remember(refinedBest.nature, { ...refinedBest.ivs, [stat]: iv }, { ...refinedBest.evs, [stat]: ev });
        }
      }

      refinedBest = best;

      if (exhausted) {
        break;
      }
    }
  }

  // the argmax above is the right FIT but the wrong thing to REPORT wherever the likelihood is
  // one-sided or flat across a band of spreads: a censored KO ("did at least this much") keeps gaining
  // likelihood as the stat climbs and a speed bound ("was at least this fast") stops losing any, so
  // the descent parks on the top end of the feasible band -- e.g. the `ko-censored` fixture's band is
  // Atk 266..275 and the argmax reports 275. This pass reports the band's middle instead, without
  // touching the likelihood itself: per searched stat, the profile likelihood over every distinct
  // reachable stat value is turned into a posterior under a flat prior and its median value is taken.
  // A well-constrained stat has a peaked profile, so its median IS its argmax and nothing moves; only
  // genuinely one-sided or flat evidence recentres. Nature stays the argmax's -- a "median nature"
  // isn't meaningful -- and stats with no evidence at all never enter `searchStats`, so they keep the
  // neutral-prior default rather than being recentred onto anything
  let centered = best;

  for (const stat of searchStats) {
    if (exhausted) {
      break;
    }

    const byValue = new Map<number, ProfileEntry>();

    for (const iv of CandidateIvs) {
      for (const ev of CoordinateCandidateEvs) {
        const ivs = { ...centered.ivs, [stat]: iv };
        const evs = { ...centered.evs, [stat]: ev };
        const key = candidateKey({ nature: centered.nature, ivs, evs });
        let candidate = seen.get(key);

        if (!candidate) {
          candidate = score(centered.nature, ivs, evs, key);
          seen.set(key, candidate);
        }

        const value = spreadStatsFor(state.format, candidatePokemon, centered.nature, ivs, evs, key)[stat];
        const existing = byValue.get(value);

        // fewest impossible observations first, then likelihood -- the same order the filter below
        // applies, so a value's representative is never a needlessly infeasible spelling of it
        if (!existing
          || candidate.infeasible < existing.infeasible
          || (candidate.infeasible === existing.infeasible && candidate.score > existing.score)
        ) {
          byValue.set(value, {
            value,
            iv,
            ev,
            score: candidate.score,
            infeasible: candidate.infeasible,
          });
        }
      }
    }

    const entries = [...byValue.values()].sort((left, right) => left.value - right.value);
    // the search already prefers a spread that keeps every past observation POSSIBLE over one that's
    // merely closest-to-median but infeasible somewhere; centring inherits that, or it would happily
    // recentre onto a value that strands an event outside its own roll range (measured on the L2
    // `mixed-order` case, whose Waterfall observation falls BETWEEN two adjacent rolls -- so the
    // likelihood scores it identically to out-of-range and can't hold the median in on its own)
    const ceiling = entries.reduce((left, right) => (right.score > left.score ? right : left)).infeasible;
    const feasible = entries.filter((entry) => entry.infeasible <= ceiling);
    const median = profileMedianValue(feasible);
    const picked = feasible.find((entry) => entry.value === median);

    centered = seen.get(candidateKey({
      nature: centered.nature,
      ivs: { ...centered.ivs, [stat]: picked.iv },
      evs: { ...centered.evs, [stat]: picked.ev },
    }));
  }

  endTimer(
    'searchBestCandidates() ->', seen.size, 'candidates,', scoringEvents.length, 'scoring events,',
    modifierOverride?.id || '(no modifier)',
  );

  const centeredKey = candidateKey(centered);

  // every caller reads [0] as "the estimate", so the centred candidate leads even though it scores at
  // or below the argmax; the rest stay score-ordered for anything that walks the tail
  return [
    centered,
    ...[...seen.values()]
      .filter((candidate) => candidateKey(candidate) !== centeredKey)
      .sort((a, b) => b.score - a.score),
  ];
}

interface SpeedObservation {
  residualEffect?: string;
  relation: 'attacker' | 'defender';
  otherName: string;
  bound: number | null;
  swapped: boolean;
}

// Invert the same roundings used for scoring. For a strict threshold above a tied Speed, the first
// raw stat that exceeds it minus one is the largest raw stat that could still have moved second.
const firstRawSpeedAtLeast = (
  event: HackmonsInferenceEvent,
  context: SpeedEventContext,
  threshold: number,
  override?: ModifierOverride,
): number => {
  let low = 0;
  let high = Math.max(1, threshold);
  const scaled = (raw: number) => (
    context.swappedSpeeds ? resolveOtherSpeed(event, context, raw) : resolveCandidateSpeed(event, raw, context, override)
  );

  while (scaled(high) < threshold) {
    high *= 2;
  }

  while (low < high) {
    const middle = Math.floor((low + high) / 2);

    if (scaled(middle) < threshold) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
};

const describeSpeedBound = (
  speedEvents: HackmonsInferenceEvent[],
  speedContexts: Map<string, SpeedEventContext>,
  adoptedOverride?: ModifierOverride,
  adoptedSpeedModifier?: HackmonsModifierClass,
): string[] => {
  const observations: SpeedObservation[] = [];

  speedEvents.forEach((event) => {
    const context = speedContexts.get(event.id);

    if (!context?.samePriority || !context.relation) {
      return;
    }

    const { relation, swappedSpeeds } = context;
    const faster = swappedSpeeds ? relation === 'defender' : relation === 'attacker';
    const otherName = relation === 'attacker' ? event.defenderName : event.attackerName;
    const fixedSpeed = swappedSpeeds
      ? context.otherRawSpe && resolveCandidateSpeed(event, context.otherRawSpe, context, adoptedOverride)
      : resolveOtherSpeed(event, context);

    if (swappedSpeeds && fixedSpeed == null) {
      return;
    }

    observations.push({
      relation: faster ? 'attacker' : 'defender',
      otherName: otherName || 'opponent',
      residualEffect: event.residualEffect,
      swapped: swappedSpeeds,
      bound: fixedSpeed == null ? null : (
        faster ? firstRawSpeedAtLeast(event, context, fixedSpeed, adoptedOverride)
          : firstRawSpeedAtLeast(event, context, fixedSpeed + 1, adoptedOverride) - 1
      ),
    });
  });

  if (!observations.length) {
    return [];
  }

  // Compare bounds only after converting each observation to the same unmodified stat.
  const lowerBounds = observations.filter((o) => o.relation === 'attacker' && o.bound != null);
  const upperBounds = observations.filter((o) => o.relation === 'defender' && o.bound != null);
  const nonNumeric = observations.filter((o) => o.bound == null);

  const notes: string[] = [];

  if (adoptedSpeedModifier) {
    notes.push(`${adoptedSpeedModifier.representative} assumed`);
  }

  const tightestLower = lowerBounds.length ? lowerBounds.reduce((best, o) => (o.bound > best.bound ? o : best)) : null;
  const tightestUpper = upperBounds.length ? upperBounds.reduce((best, o) => (o.bound < best.bound ? o : best)) : null;

  // observed both ahead of and behind the same Speed: only an exact tie (broken by coin flip) does that
  if (tightestLower && tightestUpper && tightestLower.bound === tightestUpper.bound
    && !tightestLower.swapped && !tightestUpper.swapped) {
    notes.push(`Tied with ${tightestLower.otherName === tightestUpper.otherName ? tightestLower.otherName : `${tightestLower.otherName} / ${tightestUpper.otherName}`} (Spe = ${tightestLower.bound})`);
  } else {
    if (tightestLower) {
      const source = tightestLower.residualEffect ? ` via ${tightestLower.residualEffect}` : '';

      notes.push(`${tightestLower.swapped ? 'Speed Swap with' : 'Outsped'} ${tightestLower.otherName} (Spe ≥ ${tightestLower.bound})${source}`);
    }

    if (tightestUpper) {
      const source = tightestUpper.residualEffect ? ` via ${tightestUpper.residualEffect}` : '';

      notes.push(`${tightestUpper.swapped ? 'Speed Swap with' : 'Outsped by'} ${tightestUpper.otherName} (Spe ≤ ${tightestUpper.bound})${source}`);
    }
  }

  const seenNonNumeric = new Set<string>();

  nonNumeric.forEach((o) => {
    const note = `${o.relation === 'attacker' ? 'Outsped' : 'Outsped by'} ${o.otherName}`;

    if (!seenNonNumeric.has(note)) {
      seenNonNumeric.add(note);
      notes.push(note);
    }
  });

  return notes;
};

export const inferHackmonsSpread = (
  liveState: CalcdexBattleState,
  events: HackmonsInferenceEvent[],
  ignoredEventCount: number,
): HackmonsInferenceMap => {
  if (!isInferenceFormat(liveState?.format)) {
    return {};
  }

  const state = withoutCalcdexEdits(liveState);

  DamageContextMemo.clear();

  // seed every currently-revealed opponent Pokemon with a blank (zero-event) entry, independent of
  // whether it has any events yet -- this is what lets the Estimated Spread UI show an immediate
  // neutral-prior baseline (default IV/EV/nature, no assumptions) at the start of a battle or right
  // after a reload, instead of nothing at all. Presets Calcdex suggests elsewhere are usually
  // meaningless for Hackmons Cup's random sets, so an explicit "nothing observed yet" from this
  // feature is more honest than leaving that slot blank.
  const grouped = (state[state.opponentKey]?.pokemon || [])
    .filter((pokemon) => !!pokemon?.speciesForme && !!pokemon?.calcdexId)
    .reduce((output, pokemon) => {
      output[pokemon.calcdexId] = [];

      return output;
    }, {} as Record<string, HackmonsInferenceEvent[]>);

  events.forEach((event) => {
    const attackerMatch = findPokemonByLogName(state, event.attackerName, event.attackerKey, event.attackerId);
    const defenderMatch = findPokemonByLogName(state, event.defenderName, event.defenderKey, event.defenderId);
    // a side transformed at the time had another mon's stats: the hit says nothing of its own spread, and
    // nothing of its opponent's unless that is the mon it copied (an Illusion revealed since re-keys the
    // hit to a mon the copier never copied)
    const fits = (own: HackmonsInferencePokemonSnapshot, other: HackmonsInferencePokemonSnapshot, id: string) => (
      !own?.transformedInto && (!other?.transformedInto || other.transformedInto === id)
    );
    const related = [
      fits(event.attackerSnapshot, event.defenderSnapshot, event.attackerId) ? attackerMatch : null,
      fits(event.defenderSnapshot, event.attackerSnapshot, event.defenderId) ? defenderMatch : null,
    ].filter((match) => match?.playerKey === state.opponentKey && !!match?.pokemon?.calcdexId);

    related.forEach((match) => {
      const id = match.pokemon.calcdexId;
      grouped[id] = [...(grouped[id] || []), event];
    });
  });

  const inference = Object.entries(grouped).reduce((output, [calcdexId, candidateEvents]) => {
    const candidateMatch = ['p1', 'p2', 'p3', 'p4'].flatMap((key: CalcdexPlayerKey) => state[key]?.pokemon || [])
      .find((pokemon) => pokemon.calcdexId === calcdexId);

    if (!candidateMatch) {
      return output;
    }

    // per-mon memoization: only re-run the (expensive) search when *this* mon's events change, so
    // appending a battle log step doesn't recompute every opponent Pokemon from scratch each sync
    const signature = candidateEvents
      .map((event) => `${event.id}:${event.damage || ''}:${event.maxHp || ''}:${event.startHp ?? ''}:${eventSnapshotSignature(event)}`)
      .join(';');

    // the key must ALSO capture the calc-relevant identity of every mon the events resolve to: right
    // after a reload, a historical attacker/defender can resolve to a client-sourced roster entry
    // that's missing its server-known item/ability (neither appears in the replayed log without an
    // explicit reveal line), so the evaluation SUCCEEDS but models a plain neutral attacker (e.g. a
    // Choice Band + Huge Power Waterfall at ~1/3 of its real damage). Keyed on events alone, that
    // poisoned result would be pinned forever once cached -- the events never change just because
    // `myPokemon` finishes repopulating a tick later. Folding each participant's ability/item/source
    // in makes the key change when the roster data completes, so the next sync re-searches with it
    const participantTriples: Record<string, { logName: string; playerKey: CalcdexPlayerKey; logId: string; }> = {};

    candidateEvents.forEach((event) => {
      participantTriples[`${event.attackerKey || ''}:${event.attackerId || ''}:${event.attackerName || ''}`] = {
        logName: event.attackerName,
        playerKey: event.attackerKey,
        logId: event.attackerId,
      };
      participantTriples[`${event.defenderKey || ''}:${event.defenderId || ''}:${event.defenderName || ''}`] = {
        logName: event.defenderName,
        playerKey: event.defenderKey,
        logId: event.defenderId,
      };
    });

    const participantSignature = Object.values(participantTriples)
      .map(({ logName, playerKey, logId }) => {
        const participant = findPokemonByLogName(state, logName, playerKey, logId)?.pokemon;

        return participant
          ? [
            participant.calcdexId,
            formatId(participant.dirtyAbility || participant.ability),
            formatId(participant.dirtyItem || participant.item),
            participant.source || '',
          ].join('~')
          : 'unresolved';
      })
      .join(';');

    const monCacheKey = [state.battleId, state.format, CacheVersion, calcdexId, signature, participantSignature].join('|');
    const cachedState = InferenceCache.get(monCacheKey);

    if (cachedState) {
      output[calcdexId] = cachedState.ignoredEventCount === ignoredEventCount
        ? cachedState
        : { ...cachedState, ignoredEventCount };

      return output;
    }

    const endMonTimer = runtimer(l.scope, l);

    // damage rolls are memoized across this mon's ENTIRE search (phase 1 + every modifier hypothesis)
    // and persisted across syncs too (perf audit remedy #4). Each entry is keyed by its event's context
    // id, whose signature already covers every participant's ability/item/state -- so a participant
    // change re-keys exactly the events it touches. Keying the whole store on the participant list (as
    // this used to) threw away every cached roll whenever the mon met a new opponent.
    const rollCacheKey = [state.battleId, calcdexId].join('|');
    const rollCache = RollCacheStore.get(rollCacheKey) || new Map<string, CachedDamageRolls>();

    RollCacheStore.set(rollCacheKey, rollCache);

    if (RollCacheStore.size > 64) {
      RollCacheStore.delete(RollCacheStore.keys().next().value);
    }

    const candidates = searchBestCandidates(state, candidateEvents, candidateMatch, rollCache);

    const damageContexts = new Map<string, DamageEventContext>();

    candidateEvents
      .filter((event) => event.eventType !== 'speed')
      .forEach((event) => damageContexts.set(event.id, resolveDamageEventContext(state, event, candidateMatch)));

    const [phaseOneBest] = candidates;
    const phaseOneMatches = phaseOneBest ? evaluatePublishedMatches(
      state,
      candidateEvents,
      candidateMatch,
      phaseOneBest,
      damageContexts,
      rollCache,
    ) : [];
    const triggers = phaseOneBest && candidateEvents.length
      ? collectModifierTriggers(state, candidateEvents, candidateMatch, phaseOneMatches, damageContexts, rollCache)
      : [];
    const jointConflictTriggers = phaseOneBest && candidateEvents.length
      ? collectJointConflictTriggers(candidateEvents, phaseOneMatches, damageContexts)
      : [];
    const parentalBondTriggers = phaseOneBest && candidateEvents.length
      ? collectParentalBondTriggers(state, candidateEvents, damageContexts)
      : [];
    const typeChangeTrigger = phaseOneBest && candidateEvents.length
      ? collectTypeChangeTrigger(state, candidateEvents, damageContexts)
      : null;
    const unawareTriggers = phaseOneBest && candidateEvents.length
      ? collectUnawareTriggers(candidateEvents, phaseOneMatches, damageContexts)
      : [];
    const modifierSearch = (triggers.length || jointConflictTriggers.length || parentalBondTriggers.length || typeChangeTrigger || unawareTriggers.length)
      ? searchModifierHypotheses(
        state,
        candidateEvents,
        candidateMatch,
        phaseOneMatches,
        damageContexts,
        triggers,
        jointConflictTriggers,
        parentalBondTriggers,
        typeChangeTrigger,
        unawareTriggers,
        rollCache,
        phaseOneBest,
      )
      : { possible: [] };
    const adoptedModifier = modifierSearch.adopted;

    const speedContexts = new Map<string, SpeedEventContext>();

    candidateEvents
      .filter((event) => event.eventType === 'speed')
      .forEach((event) => speedContexts.set(event.id, resolveSpeedEventContext(state, event, candidateMatch)));

    const speedTrigger = collectSpeedTrigger(state, candidateEvents, candidateMatch, speedContexts);
    // audit fix A2: a damage-side ability adoption normally also pins the speed search's ability slot
    // (a mon can only hold one ability) -- but Slow Start's Atk half and Spe half are the SAME
    // ability, linked via `pairedClassId`, so skip the pin in that case and let the speed search still
    // evaluate (and potentially co-adopt) the paired class instead of being locked out of it entirely
    const speedPinnedSlots = computePinnedSlots(
      candidateMatch,
      candidateEvents,
      damageContexts,
      adoptedModifier && !adoptedModifier.inferredModifier.modifier.pairedClassId
        ? adoptedModifier.inferredModifier.modifier.slot
        : undefined,
    );

    // a pair holds both slots
    if (adoptedModifier?.companion) {
      speedPinnedSlots.add(adoptedModifier.companion.modifier.slot);
    }
    const speedSearch = speedTrigger
      ? searchSpeedModifierHypothesis(
        state,
        candidateEvents,
        candidateMatch,
        phaseOneMatches,
        damageContexts,
        speedContexts,
        speedTrigger,
        speedPinnedSlots,
        adoptedOverrideOf(adoptedModifier),
        rollCache,
        adoptedModifier?.candidate || phaseOneBest,
      )
      : { possible: [] };
    const adoptedSpeedModifier = speedSearch.adopted;

    const best = adoptedSpeedModifier?.candidate || adoptedModifier?.candidate || phaseOneBest;
    const adoptedOverride = mergeModifierOverrides(
      adoptedOverrideOf(adoptedModifier),
      adoptedSpeedModifier ? modifierOverrideFromClass(adoptedSpeedModifier.inferredModifier.modifier) : undefined,
    );
    const selection = modifierSelectionFromOverride(adoptedOverride);
    const adoptedSupportIds = new Set(adoptedModifier?.inferredModifier.supportingEventIds || []);
    const inferredModifiers = [
      ...(adoptedModifier ? [adoptedModifier.inferredModifier] : []),
      ...(adoptedModifier?.companion ? [adoptedModifier.companion] : []),
      ...(adoptedSpeedModifier ? [adoptedSpeedModifier.inferredModifier] : []),
      ...modifierSearch.possible,
      ...speedSearch.possible,
    ];
    // a speed modifier changes the candidate's assumed Spe, which can shift a speed-dependent move's
    // (Electro Ball/Gyro Ball) roll range too -- so matches are recomputed under the combined override
    // whenever one was adopted, not just reused from the damage-only search
    const matches = adoptedSpeedModifier
      ? evaluatePublishedMatches(
        state,
        candidateEvents,
        candidateMatch,
        best,
        damageContexts,
        rollCache,
        adoptedOverride,
      ).map((match) => (
        adoptedModifier && adoptedSupportIds.has(match.eventId) && isInRangeMatch(match)
          ? { ...match, outlier: null, explainedBy: adoptedClasses(adoptedModifier).map((modifier) => modifier.id).join('+') }
          : match
      ))
      : adoptedModifier
        ? adoptedModifier.matches.map((match) => (
          adoptedSupportIds.has(match.eventId) && isInRangeMatch(match)
            ? {
              ...match,
              outlier: null,
              explainedBy: adoptedClasses(adoptedModifier).map((modifier) => modifier.id).join('+'),
            }
            : match
        ))
        : phaseOneMatches;
    const coveredEventIds = new Set(inferredModifiers.flatMap((modifier) => modifier.supportingEventIds));
    const unexplainedOutliers = matches
      .filter((match) => !!match?.outlier && !coveredEventIds.has(match.eventId))
      .map((match) => {
        const event = candidateEvents.find((candidateEvent) => candidateEvent.id === match.eventId);
        const context = damageContexts.get(match.eventId);

        return describeUnexplainedOutlier(
          state,
          event,
          match,
          context,
          context ? evaluateExtremalFeasibility(state, event, candidateMatch, context, rollCache) : {},
        );
      });
    const scoredMatches = matches.filter((match) => !match?.error);
    const inRangeMatches = matches.filter(isInRangeMatch);
    const outlierMatches = matches.filter((match) => !!match?.outlier);

    // a lookup failure (attacker/defender/relation) almost always means the OTHER Pokemon involved in
    // that historical event couldn't be found in state[playerKey].pokemon -- most commonly, the auth
    // player's own roster (`myPokemon`) is transiently incomplete right after a page reload, before
    // Showdown's client has repopulated it from the next `|request|` message (this arrives separately
    // from -- and later than -- the stepQueue replay that reconstructs the visible battle log). A mon
    // that has since fainted or switched out can be genuinely missing from the roster for that brief
    // window, even though it's present again a tick or two later. This is NOT the same as a real
    // modeling gap (missing dex data, invalid move, etc.), so it shouldn't be cached below
    const hasLookupFailure = matches.some((match) => (
      /^(?:attacker|defender) lookup failed|^candidate relation failed/.test(match?.error || '')
    ));

    // always publish -- `best` is unconditionally seeded by searchBestCandidates() even with zero
    // events (the plain neutral-nature/default-IV-EV baseline), so this is really just a defensive
    // guard against a malformed score, not a gate on "do we have enough evidence". A mon with zero
    // events publishes that neutral baseline as an honest "nothing observed yet" prior instead of
    // showing nothing; an event that lands outside the modeled range (e.g. an unmodeled move mechanic,
    // or a boosted/reduced hit) is tagged via `outlier` above rather than withholding the rest of an
    // otherwise-good fit
    const shouldPublishEstimate = best && Number.isFinite(best.score);

    const publishedEventIds = new Set(matches.map((match) => match.eventId));
    const publishedEvents = candidateEvents.filter((event) => (
      event.eventType !== 'speed' && publishedEventIds.has(event.id)
    ));
    const speedNotes = describeSpeedBound(
      candidateEvents.filter((event) => event.eventType === 'speed'),
      speedContexts,
      adoptedOverride,
      adoptedSpeedModifier?.inferredModifier.modifier,
    );

    const monInference: HackmonsInferenceState = {
      events: publishedEvents,
      ignoredEventCount,
      updatedTurn: candidateEvents.length ? Math.max(...candidateEvents.map((event) => event.turn)) : 0,
      speedNotes,
      assumptions: {
        nature: best?.nature || NeutralNature,
        notes: [
          `Unknown spreads start from ${DefaultIv} IV / ${DefaultEv} EV on every stat.`,
          'Preset-suggested item and ability overrides are ignored during spread inference.',
          'Recent direct damage is fit with a roll likelihood and a heavy-tailed multiplier prior.',
          'Only direct move damage is modeled.',
          'Speed is inferred as a bound from turn order, not an exact value.',
          'Unknown volatile effects may lower confidence.',
          ...(!candidateEvents.length ? [
            'No battle events observed yet for this Pokemon -- showing the default neutral spread.',
          ] : []),
          ...(outlierMatches.length ? [
            `${outlierMatches.length} damage event${outlierMatches.length === 1 ? '' : 's'} fell outside `
              + 'the modeled range (see per-event outlier tags) -- possibly a boosted/reduced hit or an '
              + 'unmodeled move mechanic, not yet inferred.',
          ] : []),
          ...(inferredModifiers.map((modifier) => (
            `${modifier.adopted ? 'Likely' : 'Possible'} hidden ${modifier.modifier.slot}: `
              + `${formatModifierEffect(modifier.modifier)} `
              + `(${modifier.modifier.examples.join(' / ')}).`
          ))),
        ],
      },
      estimate: shouldPublishEstimate ? {
        level: candidateMatch.level || state.defaultLevel || 100,
        nature: best.nature,
        ivs: best.ivs,
        evs: best.evs,
        confidence: confidenceFromMatches(matches),
        confidenceRatio: scoredMatches.length ? inRangeMatches.length / scoredMatches.length : 0,
        score: best.score,
        selection,
        matches,
        inferredModifiers,
        unexplainedOutliers,
      } : null,
    };

    trimRollCache(rollCache);

    output[calcdexId] = monInference;

    endMonTimer('inferHackmonsSpread() ->', calcdexId, candidateEvents.length, 'events (cache miss)');

    // skip caching a result tainted by a transient lookup failure -- otherwise the event signature
    // that gates the cache key never changes just because a DIFFERENT player's roster later became
    // complete, and the stale error would be pinned forever instead of self-healing on the next tick
    if (!hasLookupFailure) {
      InferenceCache.set(monCacheKey, monInference);

      if (InferenceCache.size > 64) {
        InferenceCache.delete(InferenceCache.keys().next().value);
      }
    }

    return output;
  }, {} as HackmonsInferenceMap);

  return inference;
};
