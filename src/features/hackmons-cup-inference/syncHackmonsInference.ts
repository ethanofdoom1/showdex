import { type CalcdexBattleState, type CalcdexPlayerKey } from '@showdex/interfaces/calc';
import { formatId } from '@showdex/utils/core';
import { getGenDexForFormat } from '@showdex/utils/dex';
import { parseHackmonsInferenceEvents } from './parseStepQueue';
import { inferHackmonsSpread } from './inferHackmonsSpread';
import { withLoggedLevels } from './stripCalcdexEdits';
import { traceHackmonsLatency } from './latencyTrace';
import { type HackmonsInferenceMap } from './types';

export const syncHackmonsInference = (
  state: CalcdexBattleState,
  stepQueue: string[],
  knownTeam?: Showdown.ServerPokemon[],
): HackmonsInferenceMap => {
  traceHackmonsLatency('parseStarted', { battleId: state.battleId, stepQueueLength: stepQueue.length });
  // the request's abilities are ids; the parser's ability history holds names, as the log prints them
  const dex = getGenDexForFormat(state.format);
  const parsed = parseHackmonsInferenceEvents(stepQueue, state.battleId, knownTeam?.map((mon) => ({
    ...mon,
    ability: dex?.abilities.get(formatId(mon.ability) as never)?.name || mon.ability,
  })));
  traceHackmonsLatency('parseCompleted', { battleId: state.battleId, eventCount: parsed.events.length });

  const inference = inferHackmonsSpread(withLoggedLevels(state, stepQueue), parsed.events, parsed.ignoredEventCount);

  parsed.pendingIllusionSlots.forEach((slot) => {
    const player = state[slot.slice(0, 2) as CalcdexPlayerKey];
    const index = player?.activeIndices?.[slot.charCodeAt(2) - 'a'.charCodeAt(0)];
    const id = player?.pokemon?.[index]?.calcdexId;

    if (inference[id]) inference[id] = { ...inference[id], suspectedIllusion: true };
  });

  traceHackmonsLatency('inferCompleted', { battleId: state.battleId, eventCount: parsed.events.length });

  return inference;
};
