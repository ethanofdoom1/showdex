import { type CalcdexPlayerKey } from '@showdex/interfaces/calc';
import { parsePokemonDetails } from '@showdex/utils/battle/parsePokemonDetails';
import { formatId } from '@showdex/utils/core/formatId';
import { getDexForFormat } from '@showdex/utils/dex/getDexForFormat';

interface Appearance {
  slot: string;
  playerKey: CalcdexPlayerKey;
  name: string;
  species: string;
  level: number;
  index: number;
  revealedName?: string;
  revealedSpecies?: string;
  revealedLevel?: number;
  confirmed?: boolean;
  suspect?: boolean;
  resolvedName?: string;
}

const readSlot = (token?: string) => /^(p[1-4])([a-d]): (.+)$/.exec(token || '');

const generatedLevel = (stats: Showdown.StatsTable): number => {
  const base = [stats.hp, stats.atk, stats.def, stats.spa, stats.spd, stats.spe].map((stat) => 2 * stat + 152);
  const minimum = 1307;
  const start = Math.floor((100 * minimum) / (base.reduce((a, b) => a + b, 0) + 35));

  // Showdown's Hackmons Cup generator weights both offensive stats by level twice.
  for (let level = start; level < 100; level++) {
    const total = base.reduce((sum, stat, index) => {
      const value = (stat * level) / 100 + (index ? 5 : 10);

      return sum + Math.floor(index === 1 || index === 3 ? (value * level) / 100 : value);
    }, 0);

    if (total >= minimum) return level;
  }

  return 100;
};

const matchesAlias = (a: Appearance, b: Appearance): boolean => (
  a.playerKey === b.playerKey && a.name === b.name && a.species === b.species
);

export const resolveIllusion = (steps: string[], knownTeam: Pick<Showdown.ServerPokemon, 'details'>[]) => {
  const tier = steps.find((step) => step.startsWith('|tier|'))?.split('|')[2];
  const disguisesLevel = steps.some((step) => step.startsWith('|rule|Illusion Level Mod:'));
  const generatedTier = /^(?:gen[789]hackmonscup|gen9doubleshackmonscup|gen9brokencup)$/.test(formatId(tier))
    && !steps.some((step) => /^\|rule\|(?:Adjust Level|Level Clause Mod)/i.test(step));
  const unresolvedNames = new Set<string>();

  if (!generatedTier && !steps.some((step) => step.startsWith('|poke|') || step.startsWith('|replace|'))) {
    return { steps, pendingSlots: [], unresolvedNames };
  }

  const dex = generatedTier && !disguisesLevel ? getDexForFormat(tier) : null;
  const appearances: Appearance[] = [];
  const active = new Map<string, Appearance>();
  const previews = new Map<string, { speciesForme?: string; level?: number; }[]>();
  const teamSizes = new Map<string, number>();
  const levels = new Map<string, number[]>();

  const getGeneratedLevels = (species: string): number[] => {
    if (!dex || !species) return [];

    if (!levels.has(species)) {
      const forme = dex.species.get(species);
      const base = forme?.baseSpecies && dex.species.get(forme.baseSpecies);
      // A switch can report a battle forme while the team's starting forme determined the level.
      const forms = new Set([species, base?.name, ...(base?.otherFormes || [])].filter(Boolean));
      const possibilities = [...forms].map((name) => dex.species.get(name)?.baseStats).filter(Boolean);

      levels.set(species, possibilities.map(generatedLevel));
    }

    return levels.get(species);
  };

  const contradictsGeneratedLevel = (species: string, level: number) => {
    const possible = getGeneratedLevels(species);

    return possible.length > 0 && !possible.includes(level);
  };

  const exchangeSlots = (current: Map<string, Appearance>, token: RegExpExecArray, position: string) => {
    const source = token[1] + token[2];
    const target = token[1] + 'abcd'[Number(position)];
    const first = current.get(source);
    const second = current.get(target);

    current.delete(source);
    current.delete(target);

    if (first) current.set(target, first);
    if (second) current.set(source, second);
  };

  steps.forEach((step, index) => {
    if (!/^\|(?:switch|drag|replace|swap|poke|teamsize|-ability)\|/.test(step)) return;

    const [, type, token, details, extra] = step.split('|');
    const participant = readSlot(token);

    if (type === 'poke') {
      const preview = parsePokemonDetails(details);

      if (preview) previews.set(token, [...(previews.get(token) || []), preview]);

      return;
    }

    if (type === 'teamsize') {
      teamSizes.set(token, Number(details));
      return;
    }

    if (!participant) return;

    const playerKey = participant[1] as CalcdexPlayerKey;
    const slot = playerKey + participant[2];
    const name = participant[3];
    const current = active.get(slot);

    if (type === 'swap') {
      exchangeSlots(active, participant, details);
      return;
    }

    if (type === '-ability') {
      // A native ability announced during the disguise would identify the Illusion user.
      // An ability other than Illusion announced by the displayed Pokemon confirms its appearance.
      if (current && current.name === name && !extra && formatId(details) !== 'illusion') {
        current.confirmed = true;
      }

      return;
    }

    const parsed = parsePokemonDetails(details);
    const species = parsed?.speciesForme;
    const level = parsed?.level || 100;

    if (type === 'replace') {
      if (current && species) {
        current.revealedName = name;
        current.revealedSpecies = species;
        current.revealedLevel = level;
      }

      return;
    }

    if (!species) return;

    const appearance: Appearance = {
      slot,
      playerKey,
      name,
      species,
      level,
      index,
    };

    active.set(slot, appearance);
    appearances.push(appearance);
  });

  const reveals = appearances.filter((entry) => entry.revealedName && (
    entry.name !== entry.revealedName || entry.species !== entry.revealedSpecies || entry.level !== entry.revealedLevel
  ));

  // Showdown can keep the same tier label when a custom challenge overrides every level.
  const generated = !!dex && !knownTeam.some(({ details }) => {
    const pokemon = parsePokemonDetails(details);

    return contradictsGeneratedLevel(pokemon?.speciesForme, pokemon?.level || 100);
  }) && !appearances.some((entry) => (
    entry.revealedName
      ? contradictsGeneratedLevel(entry.revealedSpecies, entry.revealedLevel)
      : entry.confirmed && contradictsGeneratedLevel(entry.species, entry.level)
  ));

  if (!disguisesLevel) {
    appearances.forEach((entry) => {
      if (entry.confirmed || entry.revealedName) return;

      const preview = previews.get(entry.playerKey)?.filter((pokemon) => pokemon.speciesForme === entry.species);

      entry.suspect = preview?.length
        ? !preview.some((pokemon) => (pokemon.level || 100) === entry.level)
        : generated && contradictsGeneratedLevel(entry.species, entry.level);
    });
  }

  reveals.forEach((reveal) => {
    reveal.resolvedName = reveal.revealedName;
    reveal.suspect = false;

    // With only two Pokemon, consecutive switches using the same disguise must alternate.
    if (teamSizes.get(reveal.playerKey) === 2) {
      const stints = appearances.filter((entry) => entry.slot === reveal.slot);
      const index = stints.indexOf(reveal);

      [-1, 1].forEach((direction) => {
        for (let n = 1; stints[index + n * direction] && matchesAlias(stints[index + n * direction], reveal); n++) {
          const entry = stints[index + n * direction];

          if (!entry.revealedName) {
            entry.resolvedName = n % 2 ? entry.name : reveal.revealedName;
            entry.suspect = false;
          }
        }
      });
    }
  });

  appearances.forEach((entry) => {
    if (entry.resolvedName || entry.confirmed) return;

    const onSide = reveals.filter((reveal) => entry.playerKey === reveal.playerKey);
    const identities = new Set(onSide.map((reveal) => reveal.revealedName));
    const user = identities.size === 1 ? onSide[0] : null;
    const fromPreview = previews.get(entry.playerKey)?.filter((preview) => (preview.level || 100) === entry.level);
    const uniqueHolder = generated || teamSizes.get(entry.playerKey) === 2
      || (fromPreview?.length === 1 && user?.revealedSpecies === fromPreview[0].speciesForme);

    if (!disguisesLevel && entry.suspect && uniqueHolder && user?.revealedLevel === entry.level) {
      entry.resolvedName = user.revealedName;
      entry.suspect = false;
    } else if (onSide.some((reveal) => matchesAlias(entry, reveal) && entry.level === reveal.level)) {
      // A same-level appearance separated by other switches has no reliable assignment.
      entry.suspect = true;
    }
  });

  const unresolved = new Map(appearances.filter((entry) => entry.suspect && !entry.resolvedName)
    .map((entry) => [entry, `Unresolved Illusion ${entry.index}`]));
  unresolved.forEach((name) => unresolvedNames.add(name));
  const pendingSlots = [...active].filter(([, entry]) => unresolved.has(entry)).map(([slot]) => slot);

  if (!unresolved.size && !reveals.length) {
    return { steps, pendingSlots, unresolvedNames };
  }

  const byIndex = new Map(appearances.map((entry) => [entry.index, entry]));
  active.clear();
  const corrected = steps.map((step, index) => {
    const entering = byIndex.get(index);

    if (entering) active.set(entering.slot, entering);

    const parts = step.split('|');
    const replacement = parts.map((part) => {
      const prefix = part.startsWith('[of] ') ? '[of] ' : '';
      const token = readSlot(part.slice(prefix.length));
      const entry = token && active.get(token[1] + token[2]);
      const name = entry && (entry.resolvedName || unresolved.get(entry));

      return name && token[3] === entry.name ? `${prefix}${token[1]}${token[2]}: ${name}` : part;
    });

    if (parts[1] === 'swap') {
      const token = readSlot(parts[2]);

      if (token) exchangeSlots(active, token, parts[3]);
    }

    return replacement.join('|');
  });

  return { steps: corrected, pendingSlots, unresolvedNames };
};
