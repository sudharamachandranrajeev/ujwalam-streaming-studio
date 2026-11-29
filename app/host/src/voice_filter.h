// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: character voice filter (R1 phase 6c, D458). A libobs audio filter "ujw_voice_filter" that runs the
// voice_dsp.h chain on a mic source. It knows no character: its one setting is "chain" (a JSON chain object from
// data/games/codm/voices.json, sent by services/voice) or "" for Off. A new chain is built on the caller's thread and
// handed to the audio thread, which crossfades to it over 20 ms: no dropout, no click, no source rebuild.
// The filter is named "ujw:voice"; place() keeps it before the compressor/duck/limiter tools. Chain and label are
// settings, so obs_source_copy_filters (the audio watchdog's rebuild) carries the voice to the new source.
#pragma once

#include "json.h"

#include <obs.h>

namespace voicefx {

void register_type();
// Sets the voice on `src`: chain = null -> Off (the filter stays, passes the voice dry, so the next switch also
// crossfades). Throws rpc::Error(INVALID_PARAMS) for a bad chain. Returns status().
json::Value apply(obs_source_t *src, const json::Value &chain, const std::string &label);
// Moves ujw:voice (only it) to run after suppression/gate/EQ/gain and before compressor, duck and limiter.
void place(obs_source_t *src);
// {on, label, latencyMs} of the voice filter on `src` (on false without one).
json::Value status(obs_source_t *src);

} // namespace voicefx
