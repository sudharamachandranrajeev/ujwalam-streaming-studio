# Third-party notices

Third-party software and model files that Ujwalam uses or would ship. Each entry gives the licence and where it was checked. Publishing rules (what must never be distributed) are in `docs/licence-headers.md`.

The OCR packages below are not bundled: they live in the project-local, gitignored `.venv` (OCR worker, P2) and are pinned in `services/clip/requirements-ocr.lock.txt`. Before any distribution (P17), ship each licence text beside the component and re-check every entry. The Alpha 0 zip (D133) bundles a subset of the OBS runtime; see the next section.

## Alpha 0 package: OBS runtime subset (2026-11-05)

`tools/package/build-alpha.mjs` copies only the OBS runtime files that the host exe and the 14 loaded plugins import (PE import closure). The zip then lists every copied file with its reason in `notices/OBS-RUNTIME-FILES.txt`. Per-file licence mapping goes in `notices/THIRD-PARTY.txt`. The zip also carries the GPL-2.0 text (`notices/GPL-2.0.txt`, from the runtime's `data/obs-studio/license/gplv2.txt`) and a written source offer (`notices/SOURCE-OFFER.txt`). Node.js is not bundled: the user installs it.

| Component | Shipped files | Licence | Status |
|---|---|---|---|
| OBS Studio 32.1.2 (libobs, plugins, helper exes) | `obs.dll`, `libobs-*.dll`, `obs-frontend-api.dll`, 14 plugins, `obs-ffmpeg-mux.exe` and the encoder test exes | GPL-2.0-or-later | The runtime was built from the 32.1.2 tag: UNVERIFIED |
| OBS Studio 32.1.2 obs-nvenc, **modified** (2026-11-06) | `obs-nvenc.dll` (replaces the official file in the runtime; the original is kept in `<runtime>/../runtime-originals/`) | GPL-2.0-or-later | See "Modified OBS file" below |
| w32-pthreads | `w32-pthreads.dll` | LGPL-2.1-or-later (OBS fork of pthreads-win32) | UNVERIFIED |
| FFmpeg (OBS build) | `avcodec`, `avformat`, `avutil`, `avfilter`, `avdevice`, `swresample`, `swscale` | **GPL-3.0-or-later** (verified 2026-11-05: `avcodec-61.dll`'s own build-config string has `--enable-gpl --enable-version3`, no `--enable-nonfree`; see `docs/evidence/2026-11-05-licence-verification.md`) | Verified |
| x264 | `libx264-*.dll` | GPL-2.0-or-later | from obs-deps; build 164 confirmed |
| Qt 6 | `Qt6Core`, `Qt6Gui`, `Qt6Widgets` (obs-browser and obs-frontend-api import them); the studio shell's own kit DLLs in `studio/` (Core, Gui, Widgets, Network; Qt Quick set from 2026-11-11), its platform plugins and the Qt Quick import plugins in `studio/qml/` | LGPL-3.0-only, version **6.8.3 confirmed** (2026-11-05) | Relinking compliance note: `docs/notices-qt-relinking.md`. LGPL-3.0 + GPL-3.0 texts now checked in at `docs/licenses/`; `tools/package/build-alpha.mjs` still needs to copy them into the zip's `notices/` |
| CEF / Chromium (obs-browser) | `libcef.dll`, `chrome_elf.dll`, `*.pak`, `icudtl.dat`, `v8_context_snapshot.bin`, `libEGL`, `libGLESv2`, `locales/en-US.pak` only | BSD-3-Clause (CEF, verified verbatim) plus Chromium's bundled third-party licences (best-available source, 2026-11-05) | `docs/licenses/CEF-LICENSE.txt` + `CEF-CHROMIUM-CREDITS-source.md`; platform/version caveat and recommended exact-match steps: `docs/evidence/2026-11-05-cef-credits-sourcing.md` |
| zlib, curl, SRT, librist, libdatachannel, LuaJIT | as imported | Zlib; curl (MIT-style); MPL-2.0; BSD-2-Clause; MPL-2.0; MIT | from obs-deps; not re-checked |

Not shipped: Microsoft fonts, `legacy/`, any font file except the pinned OFL theme fonts (next section, D344), `.pdb` symbols, disabled modules (obs-websocket, win-capture, rtmp-services, VST and others), Qt plugins, the frontend's data and scripting files, and CEF locales other than en-US. The Visual C++ runtime and `d3dcompiler_47.dll` are not bundled either: they are system prerequisites, and the installer checks the VC++ runtime.

### Modified OBS file: obs-nvenc.dll (2026-11-06)

`obs-nvenc.dll` is not the official OBS binary. It is built from OBS Studio 32.1.2 sources (tag `32.1.2`, commit
`fb4d98bf88fae5fc85cb11fc57f7c5e309282194`) with one upstream change applied: obs-studio commit
`bd96ff53ddfc0787dd7b17344252ff6f6afb31d5` "obs-nvenc: Fix resource destruction order" (2026-02-10, first released
in 32.2.0). Reason: the official 32.1.2 plugin crashes the host on encoder destroy
(`docs/adr/2026-11-05-obs-nvenc-destroy-order.md`, `docs/evidence/2026-11-05-host-shutdown-av.md`). Its version
resource says so in its "Comments" field. It is not signed by the OBS Project (the official file is).

- Licence: GPL-2.0-or-later, the same as the unmodified plugin (OBS Studio `COPYING`).
- Corresponding source: the OBS Studio 32.1.2 tag above, plus the diff `tools/obs-patch/patches/obs-nvenc-bd96ff53dd.diff`
  (byte-identical to the upstream commit's diff; checked by the build script), the build project
  `tools/obs-patch/obs-nvenc/CMakeLists.txt`, the NVIDIA headers `nv-codec-headers` tag `n12.2.72.0` (commit
  `c69278340ab1d5559c7d7bf0edf615dc33ddbba7`, MIT-style licence in its own header files), and the build script
  `tools/obs-patch/build-obs-nvenc.mjs`. Every input and the output SHA-256 are pinned in
  `tools/obs-patch/obs-nvenc.manifest.json`.
- The zip's `notices/SOURCE-OFFER.txt` names this modification and where its source is; the written offer there covers it.
- `tools/package/build-alpha.mjs` refuses to package a runtime whose `obs-nvenc.dll` is not the patched build.
- When the runtime moves to OBS 32.2 or later (the fix is upstream there), drop the patch and this entry.

Before a build goes to anyone other than the user: check each remaining
UNVERIFIED row, confirm the source offer (`docs/plan/2026-10-29-v1-decisions.md`,
D133). **Resolved 2026-11-05:** the LICENSE vs FFmpeg conflict (now
GPL-3.0-or-later project-wide) and CEF/Chromium credits (best-available
source checked in, platform/version caveat documented) — see
`docs/evidence/2026-11-05-licence-verification.md` and
`docs/evidence/2026-11-05-cef-credits-sourcing.md`.

## Bundled theme fonts (2026-11-11, D344)

Three open-licence families, all **SIL Open Font Licence 1.1** (licence text checked in each family's own file, copied
unchanged beside the fonts as `data/fonts/<Family>-OFL.txt`). The files are downloaded unmodified (curl from the
upstream repositories, never installed into Windows) and pinned by SHA-256 in `tools/package/manifest.mjs`
(`OFL_FONTS`); `tests/package-alpha.test.mjs` fails if a file's bytes or a hash line here change. The studio loads them
at start with `QFontDatabase::addApplicationFont` from `data/fonts` beside the app (this process only). Only the
regular, semibold and bold weights the themes use are shipped. Microsoft fonts (Corbel, Consolas) stay forbidden.

| Family | Used by | Version (name table) | Source | Licence |
|---|---|---|---|---|
| Inter | daylight-blue, sand-teal | 4.001 (git-9221beed3), release 4.1 | `https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip` (zip SHA-256 `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e`), entries `extras/ttf/Inter-{Regular,SemiBold,Bold}.ttf` and `LICENSE.txt` | OFL 1.1, Copyright (c) 2016 The Inter Project Authors |
| Barlow | copper-graphite | 1.408 | `https://github.com/google/fonts/raw/main/ofl/barlow/` (folder last changed in commit `6cdf01867df0813c2390f90dff7dc66c87f14cf7`, 2026-02-26), files `Barlow-{Regular,SemiBold,Bold}.ttf`, `OFL.txt` | OFL 1.1, Copyright 2017 The Barlow Project Authors |
| Exo 2 | teal-grid | 2.001 | `https://github.com/NDISCOVER/Exo-2.0/` at commit `182060cd38adf3cde0d22add3f8009d30bd48cde`, `fonts/ttf/Exo2-{Regular,SemiBold,Bold}.ttf`, `OFL.txt` | OFL 1.1, Copyright 2013 The Exo 2 Project Authors |
| Anton | BeatDrop titles (D413) | 2.116 | `https://github.com/google/fonts/` at commit `06bfe0d62a98375cb09c942fa18e68bd32cff057` (downloaded 2026-11-21), `ofl/anton/Anton-Regular.ttf`, `OFL.txt` | OFL 1.1, Copyright 2020 The Anton Project Authors |
| Chakra Petch | BeatDrop HUD-style text (D413) | 1.000 | `https://github.com/google/fonts/` at commit `06bfe0d62a98375cb09c942fa18e68bd32cff057` (downloaded 2026-11-21), `ofl/chakrapetch/ChakraPetch-{SemiBold,Bold}.ttf`, `OFL.txt` | OFL 1.1, Copyright 2018 The Chakra Petch Project Authors |
| Rajdhani | BeatDrop captions (D413) | 1.201 | `https://github.com/google/fonts/` at commit `06bfe0d62a98375cb09c942fa18e68bd32cff057` (downloaded 2026-11-21), `ofl/rajdhani/Rajdhani-{SemiBold,Bold}.ttf`, `OFL.txt` | OFL 1.1, Copyright (c) 2014 Indian Type Foundry |
| Baloo Chettan 2 | Malayalam reel captions (C4, user yes 2026-11-24) | variable, wght 400-800 | `https://github.com/google/fonts/` at commit `c13390277dfb1fcc7415d84ef7ef9cfc1e52f8c1` (downloaded 2026-11-24), `ofl/baloochettan2/BalooChettan2[wght].ttf` saved as `BalooChettan2-Variable.ttf`, `OFL.txt` | OFL 1.1, Copyright 2019 The Baloo 2 Project Authors |
| Russo One | 3D reel name looks (user yes 2026-12-10) | 1.001 | `https://github.com/google/fonts/` at commit `0971bed9ebd93c249db44ee5a31ec097da47fe24` (downloaded 2026-12-10), `ofl/russoone/RussoOne-Regular.ttf`, `OFL.txt` | OFL 1.1, Copyright (c) 2011-2012 Jovanny Lemonad |
| Black Ops One | 3D reel name looks (user yes 2026-12-10) | 1.004 | `https://github.com/google/fonts/` at commit `0971bed9ebd93c249db44ee5a31ec097da47fe24` (downloaded 2026-12-10), `ofl/blackopsone/BlackOpsOne-Regular.ttf`, `OFL.txt` | OFL 1.1, Copyright 2022 The Black-Ops Project Authors |
| Orbitron | 3D reel name looks (user yes 2026-12-10) | variable 2.001 | `https://github.com/google/fonts/` at commit `0971bed9ebd93c249db44ee5a31ec097da47fe24` (downloaded 2026-12-10), `ofl/orbitron/Orbitron[wght].ttf` saved as `Orbitron-Variable.ttf`, `OFL.txt` | OFL 1.1, Copyright 2018 The Orbitron Project Authors |
| Audiowide | 3D reel name looks (user yes 2026-12-10) | 1.003 | `https://github.com/google/fonts/` at commit `0971bed9ebd93c249db44ee5a31ec097da47fe24` (downloaded 2026-12-10), `ofl/audiowide/Audiowide-Regular.ttf`, `OFL.txt` | OFL 1.1, Copyright (c) 2012 Brian J. Bonislawsky DBA Astigmatic (AOETI) |
| Bungee | 3D reel name looks (user yes 2026-12-10) | 2.000 | `https://github.com/google/fonts/` at commit `0971bed9ebd93c249db44ee5a31ec097da47fe24` (downloaded 2026-12-10), `ofl/bungee/Bungee-Regular.ttf`, `OFL.txt` (CRLF line endings changed to LF for the repo rule; the text is unchanged) | OFL 1.1, Copyright 2023 The Bungee Project Authors |

SHA-256 of every shipped file (data/fonts/):

| File | SHA-256 |
|---|---|
| `Inter-Regular.ttf` | `40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82` |
| `Inter-SemiBold.ttf` | `78a843fade9d4612a5567302fb595b56976eb5fcebf4fea5a5912d638bafcde3` |
| `Inter-Bold.ttf` | `288316099b1e0a47a4716d159098005eef7c0066921f34e3200393dbdb01947f` |
| `Inter-OFL.txt` | `262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a` |
| `Barlow-Regular.ttf` | `95aa02c7c43096e0dd44d787ba6216864a67157e402adab59b35572e0c1577ea` |
| `Barlow-SemiBold.ttf` | `86577cb32f8abe3673db53ca0f4221e6856751a4f6730c867e00f720f8bb1fc5` |
| `Barlow-Bold.ttf` | `84e6a4d61e7c3e21f3c50ea6a4f7e5303a3467864c038be6ea3759bab8d547f9` |
| `Barlow-OFL.txt` | `186d750eb496a4c17a76385f82be6aea2ac1cf2de074a811d63786cf374ea73f` |
| `Exo2-Regular.ttf` | `b00c1abe9cccdaef971fb79d2445220ae53ab11643558d48063cb002e7e60293` |
| `Exo2-SemiBold.ttf` | `20a233e8c4b109c1203d9de6b126afff8b383eff0ccbc2bcfd7f5fde48b917f7` |
| `Exo2-Bold.ttf` | `0bae8c900d1c84abfb5264c6867ec2113fd0507680861f79b206093ebe0ce374` |
| `Exo2-OFL.txt` | `cecc43de8bf5449d88fb03a6d33b0b569df304545d3b57760863e833a6434d45` |
| `Anton-Regular.ttf` | `a4ba3a92350ebb031da0cb47630ac49eb265082ca1bc0450442f4a83ab947cab` |
| `Anton-OFL.txt` | `eee1d24ff8f553eb732237c7dd9b945a78313ed49ad6de02872a47277741b44a` |
| `ChakraPetch-SemiBold.ttf` | `45264de3204ddbd5fb3e14a2402acd5c630d16650ae5fc221d2c52da46a6734b` |
| `ChakraPetch-Bold.ttf` | `65fbf76d95651697275e19db4d717c0e95a789ddd3476478b05292104db278a0` |
| `ChakraPetch-OFL.txt` | `13831d02389d917d22fcfa6c79f98f8acbf61d230add0e73a4d4dc5f3bfb9e56` |
| `Rajdhani-SemiBold.ttf` | `94bbd25a18ca665999feb05a537de9fd2b860dcfb78bbe9ca00270825bf235da` |
| `Rajdhani-Bold.ttf` | `691470dd3286a14e9677940d0bf75796179841ba5215cbda1a2c8910a3226afd` |
| `Rajdhani-OFL.txt` | `f62ef357d3a1c3d27edd35a6e1ba350e8a8d13499797964eeadefbf0b3b15d1f` |
| `BalooChettan2-Variable.ttf` | `8f0de4f81b40d314a129c55a3a9e58411868ca9a452edb57537488853f46db86` |
| `BalooChettan2-OFL.txt` | `ad09b05dc8bc678c9daf7c4c5f7ef1f55e5726127f4330b2e98e40b9dffcb860` |
| `RussoOne-Regular.ttf` | `bc0abcc660bd8b7ad3000ecb2898a27c58a29a50f7ec81652fa12e75148d09df` |
| `RussoOne-OFL.txt` | `3ac1301549523d9861fedca12871f24e575fbd26d520632fc00ba849b471d275` |
| `BlackOpsOne-Regular.ttf` | `282a825b5f294377387e3969f765408157dbea8da0f5d0aae68c6bc704b145b3` |
| `BlackOpsOne-OFL.txt` | `f67ca4a200424868ee8fcd5464d7b35ac1cbf7723f6bfdbd19a8524689fab9a8` |
| `Orbitron-Variable.ttf` | `f42db2dd16e642258e35782916eceb1dcdbea06fb958d77ad71dc5963587e8fd` |
| `Orbitron-OFL.txt` | `ab609b0e110d622435ff337cdf233288556e011bbf9bd0550be98846c0630819` |
| `Audiowide-Regular.ttf` | `c7c0f2b0f6fad8c623e31772ce79f94a4edb9321ffce9fce978ea892d20ae730` |
| `Audiowide-OFL.txt` | `4fe01b13ffb41faa8f030d84843a95dab32792dfeeca7c072abbfd3f4d6896ad` |
| `Bungee-Regular.ttf` | `c4f5361ce120af3e6b9156d0bf379fa19cda2ea0cd18ac01fd99596c6bf66e3f` |
| `Bungee-OFL.txt` | `ff43f39d2143afa2ef0a7009629d25f62de23f0614ecdaea6dd07f6c58c5d2b1` |

The OFL "Reserved Font Name" clause: the files are unmodified, so their names are unchanged. Inter and Exo 2 come from
their own upstream releases (statics); Google Fonts ships those two only as variable fonts, which Qt may not select by
weight, so the static upstream files are used.

## OCR worker (P2a A5, installed 2026-10-27)

| Component | Version | Licence | Checked against |
|---|---|---|---|
| RapidOCR (`rapidocr`) | 3.10.0 | Apache-2.0 | wheel metadata `License-Expression: Apache-2.0`; `rapidocr-3.10.0.dist-info/licenses/LICENSE` (Apache License 2.0, "Copyright (c) 2021 RapidOCR Authors") |
| ONNX Runtime (`onnxruntime`, CPU build) | 1.31.1 | MIT | wheel metadata `License: MIT License`; the package also carries `ThirdPartyNotices.txt`, which must ship with it |
| OpenCV (`opencv-python-headless`) | 5.0.0.93 | Apache-2.0 (OpenCV); the wheel also bundles FFmpeg (`opencv_videoio_ffmpeg500_64.dll`, LGPL) and other libraries | wheel metadata `License: Apache 2.0`; `LICENSE.txt` and `LICENSE-3RD-PARTY.txt` ("FFmpeg is redistributed within all opencv-python packages") |
| NumPy (`numpy`) | 2.5.4 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | wheel metadata `License-Expression` |

Transitive packages pinned in the lockfile (pillow, shapely, pyclipper, omegaconf, PyYAML, protobuf, flatbuffers, requests and its dependencies, tqdm, colorlog, colorama, six, packaging): licences not reviewed yet. UNVERIFIED; review before distribution.

### OCR models (PaddleOCR, converted to ONNX by RapidOCR)

The three default models ship inside the `rapidocr==3.10.0` wheel (`rapidocr/models/`, listed in the wheel's `RECORD`). Nothing was downloaded at first use. Copyright in the weights: Baidu and/or the PaddleOCR rights holders; ONNX conversion and packaging: RapidOCR Authors.

| File | Upstream model | SHA-256 | Source URL (RapidOCR registry, `default_models.yaml`) | Licence |
|---|---|---|---|---|
| `PP-OCRv6_det_small.onnx` (9,929,594 B) | PP-OCRv6_small_det | `090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f` | https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv6/det/PP-OCRv6_det_small.onnx | Apache-2.0 |
| `PP-OCRv6_rec_small.onnx` (21,234,383 B) | PP-OCRv6_small_rec | `6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884` | https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv6/rec/PP-OCRv6_rec_small.onnx | Apache-2.0 |
| `ch_ppocr_mobile_v2.0_cls_mobile.onnx` (585,532 B) | ch_ppocr_mobile_v2.0_cls | `e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c` | https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/cls/ch_ppocr_mobile_v2.0_cls_mobile.onnx | Apache-2.0 |

Licence evidence (checked 2026-10-27):
- `rapidocr-3.10.0.dist-info/licenses/MODEL_LICENSES.md`: all three artifacts are Apache-2.0, with the same SHA-256 values as above.
- Hugging Face model cards `PaddlePaddle/PP-OCRv6_small_det_onnx` and `PaddlePaddle/PP-OCRv6_small_rec_onnx`: licence field `apache-2.0`.
- PaddleOCR repository `LICENSE`: Apache License, Version 2.0.
- The legacy `ch_ppocr_mobile_v2.0_cls` model has no Hugging Face card; its licence rests on the PaddleOCR repository licence and RapidOCR's notice.

Redistribution (Apache-2.0 section 4): include the Apache-2.0 text, keep the attribution, and mark the files as converted. RapidOCR's suggested notice: "Converted from an official PaddleOCR model to the indicated inference format and packaged for use with RapidOCR. The upstream model weights are copyright Baidu and/or the applicable PaddleOCR rights holders and are licensed under the Apache License, Version 2.0." No upstream `NOTICE` file was identified for these models.

### Face AI models (flag face-ai, D295 proposed)

Manifest: `data/models/face-ai.json` (committed). Files: fetched by `services/face/fetch_models.py` into `data/models/face/` (gitignored, SHA-256 checked); none is committed or shipped yet. Runtime: `onnxruntime-directml` 1.24.4 (MIT) and OpenCV in the project's `.venv-gpu`. Checked 2026-11-08.

| id (default) | File (bytes) | SHA-256 | Source | Licence |
|---|---|---|---|---|
| selfie-landscape (yes) | `selfie_segmentation_landscape.onnx` (462,338) | `7a0adcfdb1715d3b0ff0f61486d8a181c33f4a208343a5abfccbc6540e872d24` | Hugging Face `onnx-community`, rev `2497d5bec26c626c7b3c4edc6e1fefc21b64f6c3` (MediaPipe selfie segmentation, converted) | Apache-2.0 |
| selfie-square | `selfie_segmentation.onnx` (462,352) | `3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad` | Hugging Face `onnx-community`, rev `be49485c8e027524be38591817fc5cd31bd9d00e` | Apache-2.0 |
| modnet-fp16 | `modnet_fp16.onnx` (12,984,781) | `25f165da9bfd30830a575f1f0490f1acd995975cb349bc02f3d79332e1fe5cf6` | Hugging Face `Xenova/modnet`, rev `fa2fa546052fba4c08921230a26cc69a333fca12` | Apache-2.0 (repo); weights licence UNVERIFIED |
| rvm-mobilenetv3 | `rvm_mobilenetv3_fp32.onnx` (14,975,696) | `88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828` | GitHub `PeterL1n/RobustVideoMatting` release v1.0.0 | GPL-3.0 (compatible with this project; bench only) |
| yunet (yes) | `face_detection_yunet_2023mar.onnx` (232,589) | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` | Hugging Face `opencv/face_detection_yunet`, rev `3cc26e7f1014a5ee5d74a42acee58bafc9d0a310` | MIT (repo `LICENSE` SHA-256 `c83b8120c50ccbd4c4f96edf53141bdd566ebb8f8e9227e415326aa1b1aba958`) |
| facemesh-468 (yes) | `face_landmark_detector.onnx` (312,873) + `face_landmark_detector.data` (2,396,848, SHA-256 `7b4be428f66b16768aecb31954848ec9512eb444f13eaf6fc4690acc981d9732`) | `ebd4d22b162cfb3f8113fa48908859a4413c45a82a9ae0bd8a1e5a56f1fb9c5f` | Qualcomm AI Hub `mediapipe_face-onnx-float.zip` v0.66.0 (2,605,273 B, SHA-256 `f6d60fdf53ccf6fa2ce1f3b103fcc468b6860b4e707223a0a6d6733b35e0c630`); MediaPipe face mesh via MediaPipePyTorch | Apache-2.0 |

Redistribution: not done yet. Before any model ships (installer, P17): include the Apache-2.0 / MIT texts and attribution; a GPL-3.0 model (RVM) only with this GPL-3.0 project's source offer. Test image used locally only (never committed): NASA astronaut photo (public domain) from scikit-image v0.24.0, SHA-256 `88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5`.

## RareUI (design reference for the Qt Quick studio redesign, D384, 2026-11-15)

Ujwalam's studio redesign follows the look and behaviour of RareUI components (https://github.com/Codewithswappy/RareUI). No RareUI source file, image or font is copied: the QML is our own code. Where a QML file ports a design closely, its header carries the line "Design after RareUI (MIT, Swapnil Kalambe)". Plan: `docs/plan/2026-11-14-rareui-redesign.md`.

RareUI licence (MIT, from the repository's `LICENSE`, read 2026-11-14):

```
MIT License

Copyright (c) 2025 Swapnil Kalambe (RareUI)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Sonner (toasts) is also MIT; its copyright line is not recorded here yet (UNVERIFIED) and is added with the toast slice, after its `LICENSE` is fetched (plan answer Q11).

## Bundled kill sounds (2026-12-08)

Seventeen Ogg Vorbis sound effects in `data/audio/kill-sounds/` are made in this project by `tools/sounds/make-kill-sounds.mjs` (synthesised sine bells, marimba plucks, filtered noise and pads; no samples, no third-party material) and dedicated to the public domain under **CC0 1.0 Universal** (`https://creativecommons.org/publicdomain/zero/1.0/`, note shipped beside the files as `data/audio/kill-sounds/LICENSE-CC0.txt`, metadata in `data/audio/kill-sounds/manifest.json`). They replace the Kenney.nl CC0 set of 2026-12-06, which the user found too loud and abrupt. Each `.ogg` file is pinned by SHA-256 in `tools/package/manifest.mjs` (`KILL_SOUNDS`); `tests/package-alpha.test.mjs` and `tests/kill-sounds.test.mjs` fail if a file or hash changes. Checked 2026-12-08.

| File | Group | Length (s) | SHA-256 | Licence |
|---|---|---|---|---|
| `death-01.ogg` | death | 0.35 | `4765a9fac4c083b22d867483b12ae31c198c06005e1e057cb888f5d80fbb97c5` | CC0 1.0 |
| `death-02.ogg` | death | 0.57 | `2f1389280be774db9f7e16aa6fbe5afb40314befe3f06e0858583d0aec7c16e2` | CC0 1.0 |
| `death-03.ogg` | death | 0.5 | `6809a11cc085647235ed3b5bf0590ce2189005890757497cbb689b937bd99508` | CC0 1.0 |
| `hit-01.ogg` | hit | 0.12 | `36280d6e107ebd950c5b9199976d33c315539074aacfa01c6a1bea12f08ecfeb` | CC0 1.0 |
| `hit-02.ogg` | hit | 0.16 | `d953d632732de769a3217140a80c6ded2bbe1950091a1771e4eea99244ace646` | CC0 1.0 |
| `hit-03.ogg` | hit | 0.14 | `a010c5f51bd62ac79248c3abd3b8ab4f3d77b5ef9454e50aa973205488ff6643` | CC0 1.0 |
| `kill-01.ogg` | kill | 0.54 | `2a1daa96652b05f7ba397daba97cae60b54558a586730412dcd994dd4a13a6bf` | CC0 1.0 |
| `kill-02.ogg` | kill | 0.44 | `149e267f9791353245b9345c037e868d35b596c9557a0617412e6d9c0edce9dd` | CC0 1.0 |
| `kill-03.ogg` | kill | 0.45 | `c73b68f3ef07de170741e9fac4ca91761cbed8484a969627cf317795fdb1bd46` | CC0 1.0 |
| `loss-01.ogg` | loss | 1.12 | `7d25b937ff07910a51adfc1aca5e09d0d5276bfab947c5ce666ebd86e19ce407` | CC0 1.0 |
| `multi-2.ogg` | multi | 0.59 | `510efbc14eef17f4f0d2cf648322c3586642ab2b5dbf9343e6634b8ba0ce716e` | CC0 1.0 |
| `multi-3.ogg` | multi | 0.66 | `5168f2b8c87440877fb50038a83bb46691e970b84b179b79bea0eca7e712c87d` | CC0 1.0 |
| `multi-4.ogg` | multi | 0.73 | `22bca833f98c2473bac94af944ebdb5b4f0aba4d12fd2b2d3b3d29612cf06f5c` | CC0 1.0 |
| `streak-01.ogg` | streak | 0.65 | `1200e39f326a1f3c5c73e977795b920d599d300dcd1a04bd65d91451fb5b58c3` | CC0 1.0 |
| `streak-02.ogg` | streak | 0.72 | `c48a1c1384d6222f1d5c98b6ccba5293aff8a68344f2d5d0441886ef9ee0172d` | CC0 1.0 |
| `streak-03.ogg` | streak | 1.04 | `1c9e3b51f0019982596c4c2c9c913428b4469a82d170373b5ec0529afa9a4e13` | CC0 1.0 |
| `win-01.ogg` | win | 0.91 | `de52556b2a7e15337fd88be0dceb2feb1d8b44047f82d1261a89083390d3535a` | CC0 1.0 |
