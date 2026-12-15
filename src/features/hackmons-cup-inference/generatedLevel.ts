import { formatId } from '@showdex/utils/core/formatId';

// the formats whose Pokemon get a level from the generator below, one per Pokemon
export const isGeneratedLevelTier = (tier?: string): boolean => (
  /^(?:gen[789]hackmonscup|gen9doubleshackmonscup|gen9brokencup)$/.test(formatId(tier))
);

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

// every level the generator could have given this species: a battle forme can be reported while the
// team's starting forme determined the level
export const generatedLevelsOf = (
  dex: Pick<Showdown.ModdedDex, 'species'>,
  species: string,
): number[] => {
  const forme = dex.species.get(species);
  const base = forme?.baseSpecies && dex.species.get(forme.baseSpecies);
  const forms = new Set([species, base?.name, ...(base?.otherFormes || [])].filter(Boolean));

  return [...forms].map((name) => dex.species.get(name)?.baseStats).filter(Boolean).map(generatedLevel);
};
