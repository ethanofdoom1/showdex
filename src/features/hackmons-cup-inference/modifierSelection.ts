import { type CalcdexPokemon } from '@showdex/interfaces/calc';
import { HackmonsPlaceholderItem, isItemUnknown } from './placeholderItem';
import { type HackmonsInferredModifier, type HackmonsModifierSelection } from './types';

type ModifierSelectionSource = Pick<HackmonsInferredModifier, 'selection' | 'candidateSpread'>;

// `pokemon`: the mon being written to. A selection that names no item leaves the real one, which for a
// mon whose item is unknown is the inert placeholder the inference modelled it with, not none.
export const buildModifierSelectionPayload = (
  modifier: ModifierSelectionSource,
  pokemon?: Pick<CalcdexPokemon, 'source' | 'item' | 'prevItem'>,
) => ({
  dirtyAbility: modifier.selection.dirtyAbility,
  dirtyItem: modifier.selection.dirtyItem || (isItemUnknown(pokemon) ? HackmonsPlaceholderItem : null),
  evs: { ...modifier.candidateSpread.evs },
  ivs: { ...modifier.candidateSpread.ivs },
  nature: modifier.candidateSpread.nature,
});

export const buildHypothesisPayload = buildModifierSelectionPayload;

export type { HackmonsModifierSelection };
