# SPDX-License-Identifier: GPL-3.0-or-later
# Ujwalam studio shell: the Qt Quick studio window (D355; qml/), a native client of the studio UI server. The only
# studio since 2026-11-18 (the Qt Widgets window was removed; Widgets stays for the tray and the system dialogs).
# libobs stays in ujwalam-host; this links Qt only.
cmake_minimum_required(VERSION 3.24)
project(ujwalam-studio LANGUAGES CXX)
if(WIN32)
	enable_language(RC)
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)

find_package(Qt6 6.8 REQUIRED COMPONENTS Widgets Network Qml Quick QuickControls2)
# QML modules in the exe's resources under :/qt/qml (QTP0001), the path loadFromModule looks in.
qt_policy(SET QTP0001 NEW)

add_executable(ujwalam-studio WIN32
	src/main.cpp
	src/api_client.cpp
	src/api_client.h
	src/icons.cpp
	src/icons.h
	src/fx_types.cpp
	src/qml_bridge.cpp
	src/qml_bridge.h
	src/lag_monitor.h
	src/qml_studio.cpp
	src/qml_studio.h
	src/qml_tasks.cpp
	src/qml_tasks.h
	src/motion.cpp
	src/motion.h
	src/studio_log.cpp
	src/studio_log.h
	# the host's crash reporter, shared (text report only; 2026-11-08 studio crash); crash.cpp or crash_linux.cpp below
	../host/src/crash.h
	src/taskbar.cpp
	src/taskbar.h
	src/taskbar_id.h
	src/tray.cpp
	src/tray.h
	src/theme.cpp
	src/theme.h)
# Built-in theme packs (D293): data/themes/*.json embedded as :/themes/<id>.json. A file with the same id next to the
# exe, in the app-data folder or the repo replaces the embedded one; a new id there is a custom theme.
file(GLOB UJW_THEME_FILES CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/../../data/themes/*.json")
list(FILTER UJW_THEME_FILES EXCLUDE REGEX "\.schema\.json$")
qt_add_resources(ujwalam-studio themes PREFIX "/themes" BASE "${CMAKE_CURRENT_SOURCE_DIR}/../../data/themes" FILES ${UJW_THEME_FILES})
# Painted theme pictures (Molten Stone, 2026-11-27): data/theme-textures/<id>/*.png (1x and @2x, made by
# tools/theme-textures/<id>.mjs) embedded as :/theme-tex/<id>/<name>.png. Read only by a pack whose texture block names them.
file(GLOB UJW_THEME_TEX CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/../../data/theme-textures/*/*.png")
qt_add_resources(ujwalam-studio themetex PREFIX "/theme-tex" BASE "${CMAKE_CURRENT_SOURCE_DIR}/../../data/theme-textures" FILES ${UJW_THEME_TEX})
# High performance mode values (D471, HP5): data/studio/performance-mode.json as :/studio/performance-mode.json.
qt_add_resources(ujwalam-studio studiodata PREFIX "/studio" BASE "${CMAKE_CURRENT_SOURCE_DIR}/../../data/studio" FILES "${CMAKE_CURRENT_SOURCE_DIR}/../../data/studio/performance-mode.json")
# App icon: PNG sizes embedded for the window icon (QIcon needs no imageformats plugin); the .rc embeds the .ico in the exes.
file(GLOB UJW_ICON_PNGS CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/res/png/ujwalam-*.png")
qt_add_resources(ujwalam-studio appicon PREFIX "/icon" BASE "${CMAKE_CURRENT_SOURCE_DIR}/res/png" FILES ${UJW_ICON_PNGS})
target_link_libraries(ujwalam-studio PRIVATE Qt6::Widgets Qt6::Network Qt6::Qml Qt6::Quick Qt6::QuickControls2)
# The test probe's chord: action sends a key through the shortcut map as a keyboard does (QWindowSystemInterface, a QPA
# header in the private include folder; Qt is pinned to 6.8.3 in _vendor).
# Qt 6.10 and newer (the system Qt on Linux, D529) find the private parts as their own component.
if(Qt6_VERSION VERSION_GREATER_EQUAL 6.10)
	find_package(Qt6 REQUIRED COMPONENTS GuiPrivate)
endif()
target_link_libraries(ujwalam-studio PRIVATE Qt6::GuiPrivate)
# The Qt Quick studio (D355): its screens, compiled into the exe. Api, Theme and PreviewView come from
# C++ (qml_studio.cpp registers them as module Ujwalam.Core).
qt_add_qml_module(ujwalam-studio
	URI Ujwalam.Studio
	VERSION 1.0
	QML_FILES
		qml/Main.qml
		qml/Store.qml
		qml/OnAirBar.qml
		qml/ScenesPanel.qml
		qml/LayersPanel.qml
		qml/MixerPanel.qml
		qml/PreviewArea.qml
		qml/ConfirmDialog.qml
		qml/LazyDialog.qml
		qml/CloseDialog.qml
		qml/AddLayerDialog.qml
		qml/AddAudioDialog.qml
		qml/AudioToolsWindow.qml
		qml/SceneMusicWindow.qml
		qml/AddSceneDialog.qml
		qml/UButton.qml
		qml/UFocusRing.qml
		qml/UField.qml
		qml/UIconButton.qml
		qml/UPanel.qml
		qml/UChip.qml
		qml/UToggle.qml
		qml/PlayModePicker.qml
		qml/USlider.qml
		qml/USwitch.qml
		qml/USpin.qml
		qml/UCombo.qml
		qml/UCard.qml
		qml/UTexture.qml
		qml/UAmbient.qml
		qml/UCheckbox.qml
		qml/URadio.qml
		qml/UBreadcrumbs.qml
		qml/UPagination.qml
		qml/USteps.qml
		qml/UTipDrop.qml
		qml/UAvatar.qml
		qml/UTableHeader.qml
		qml/USkeleton.qml
		qml/UProgress.qml
		qml/UEmptyState.qml
		qml/UBusySwirl.qml
		qml/UBadge.qml
		qml/FeaturesCard.qml
		qml/FeatureSwitch.qml
		qml/SettingsPage.qml
		qml/SettingsClips.qml
		qml/AiFolderPicker.qml
		qml/LookFilePicker.qml
		qml/LookReferenceDialog.qml
		qml/folderUrl.js
		qml/helpSearch.js
		qml/SettingsAppearance.qml
		qml/SettingsStream.qml
		qml/SettingsTransitions.qml
		qml/SettingsPosting.qml
		qml/SettingsChat.qml
		qml/SettingsCamera.qml
		qml/SettingsShow.qml
		qml/SettingsScenes.qml
		qml/SettingsMission.qml
		qml/SettingsGameFx.qml
		qml/SettingsChatLayer.qml
		qml/SettingsLooks.qml
		qml/SettingsTransitionLooks.qml
		qml/SettingsGameFxLooks.qml
		qml/SettingsCameraPopLooks.qml
		qml/SettingsChatLooks.qml
		qml/SettingsOverlayLooks.qml
		qml/SettingsMissionLooks.qml
		qml/SettingsReelMusicLooks.qml
		qml/SettingsSceneLooks.qml
		qml/LookControls.qml
		qml/LookPreviewCard.qml
		qml/SettingsConnections.qml
		qml/OutputDialog.qml
		qml/SettingsDialog.qml
		qml/CommandPalette.qml
		qml/GrowthWindow.qml
		qml/ReviewWindow.qml
		qml/BeatDropWindow.qml
		qml/AlertStrip.qml
		qml/TaskCenter.qml
		qml/TaskWindow.qml
		qml/TaskView.qml
		qml/SpeedControl.qml
		qml/FloatSurface.qml
		qml/TaskChip.qml
		qml/ScheduleCenter.qml
		qml/SocialsBlock.qml
		qml/ScheduleView.qml
		qml/ScheduleWindow.qml
		qml/UpdateButton.qml
		qml/DownloadsList.qml
		qml/SettingsStorage.qml
		qml/TrayFlow.qml
		qml/FeedbackWindow.qml
		qml/AssistantWindow.qml
		qml/ReportDialog.qml
		qml/ImportWindow.qml
		qml/SceneBuilderWindow.qml
		qml/ScenarioWindow.qml
		qml/PostsWindow.qml
		qml/PostsView.qml
		qml/ClipsAsk.qml
		qml/ClipsFromRecording.qml
		qml/YoutubeWindow.qml
		qml/YoutubeView.qml
		qml/WorkspaceTabs.qml
		qml/CreationPage.qml
		qml/SocialsPage.qml
		qml/ClipLibrary.qml
		qml/GoLiveDialog.qml
		qml/JoinPlatformCard.qml
		qml/EditOps.qml
		qml/UMenu.qml
		qml/UMenuItem.qml
		qml/LayerMenu.qml
		qml/SceneMenu.qml
		qml/ListPlace.qml
		qml/NameDialog.qml
		qml/InspectorPanel.qml
		qml/OutputsPanel.qml
		qml/BotsPanel.qml
		qml/ElementsPanel.qml
		qml/TransitionsPanel.qml
		qml/Guide.qml
		qml/GuideBubble.qml
		qml/GuideClose.qml
		qml/HelpPanel.qml
		qml/LookPanel.qml
		qml/StatsPanel.qml
		qml/UValueSlider.qml
		qml/USpring.qml
		qml/ShadowLayers.qml
		qml/NavPill.qml)
if(WIN32)
	target_sources(ujwalam-studio PRIVATE res/ujwalam.rc ../host/src/crash.cpp)
else()
	# Linux (D529): the same crash contract with signal handlers (app/host/src/crash_linux.cpp)
	target_sources(ujwalam-studio PRIVATE ../host/src/crash_linux.cpp)
	target_link_libraries(ujwalam-studio PRIVATE ${CMAKE_DL_LIBS})
endif()
if(WIN32)
	target_link_libraries(ujwalam-studio PRIVATE user32 dbghelp shell32 ole32)
endif()
if(MSVC)
	target_compile_options(ujwalam-studio PRIVATE /W4 /permissive- /utf-8)
endif()

# ujwalam-start.exe (2026-11-08): the shortcuts' target. Starts the launcher with no console window, its output in a log
# file (src/start_stub.cpp). Win32 only, no Qt.
if(WIN32)
	add_executable(ujwalam-start WIN32 src/start_stub.cpp res/ujwalam.rc)
	target_link_libraries(ujwalam-start PRIVATE shell32 user32)
	# Static C++ runtime (single-file setup, 2026-11-19): a copy runs from the install root, where no app-local VC++ DLLs
	# sit, on a PC that may have no system-wide VC++ redistributable.
	set_property(TARGET ujwalam-start PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
	if(MSVC)
		target_compile_options(ujwalam-start PRIVATE /W4 /permissive- /utf-8)
	endif()
	# ujwalam-posting.exe (D540 M1): the posting monitor's tray icon; starts services/posting/monitor.mjs with no console
	# window (src/posting_tray.cpp). Win32 only, no Qt, static C++ runtime (it runs from the install root, as above).
	add_executable(ujwalam-posting WIN32 src/posting_tray.cpp res/ujwalam.rc)
	target_link_libraries(ujwalam-posting PRIVATE shell32 user32)
	set_property(TARGET ujwalam-posting PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
	if(MSVC)
		target_compile_options(ujwalam-posting PRIVATE /W4 /permissive- /utf-8)
	endif()
endif()
