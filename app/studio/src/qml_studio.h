// SPDX-License-Identifier: GPL-3.0-or-later
// The Qt Quick studio window (D355; docs/plan/2026-11-11-qml-studio-plan.md). The only studio window since 2026-11-18
// (the widget window was removed); main.cpp starts it for every mode. The screens live in app/studio/qml (module
// Ujwalam.Studio); they reach the C++ core through the Api, Theme and PreviewView types of qml_bridge.h (module
// Ujwalam.Core), on the UI server's routes.
// The launcher's lines stay the same: "studio attach: ready", "studio attach: ready (hidden)", "studio attach: preview
// <c> embedded", "studio swap: ...", "studio close: stop tasks (n)" and the probe's "studio probe: {json}".
#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QObject>
#include <memory>

class ApiClient;
class QQmlApplicationEngine;
class QQuickWindow;
class QmlApi;
class QmlTheme;

class QmlStudio : public QObject {
	Q_OBJECT
public:
	// Normal: shown and activated (D316). Hidden (LU4 tests): a real native window that is never shown, so the host can
	// embed its previews into hidden handles. Probe (tests, offscreen platform): shown off screen, read by probe().
	enum class Mode { Normal, Hidden, Probe };
	// LU4 studio swap (D346): the exit code of a close for an update (services/supervisor/slots.mjs STUDIO_SWAP_EXIT).
	// Not a user close: no quit lock, no dialog, and the launcher does not stop the host.
	static constexpr int kSwapExitCode = 75;
	explicit QmlStudio(ApiClient *api, QObject *parent = nullptr);
	~QmlStudio() override;
	// Loads Main.qml, places the window for the mode and starts its loads and polls. false: QML did not load (logged).
	bool begin(Mode mode);
	// begin() in two steps (early start, 2026-11-19): load() loads Main.qml with nothing on screen (before the login, while
	// the host starts); reveal() places the window for the mode and starts its loads and polls, once the saved theme is
	// applied. reveal() needs a load() that returned true.
	bool load(Mode mode);
	void reveal();
	// LU4 studio swap (D346): exit kSwapExitCode, nothing stopped (the host and its outputs keep running).
	void swapClose();
	void close();
	// Tests: the objectName tree of the window (and its popups) plus the screens' own state; one action per call
	// (click:<objectName> | theme:<id> | effects:<mode>); a PNG of the window.
	// layout-check:<label> (D389) walks every visible item of the window and its popups and records what it found: an item
	// outside the clipped area it sits in, text wider than its box with no elide, two sibling controls that intersect. The
	// results are in probe()'s "layout" list. UJWALAM_STUDIO_PROBE_SIZE=WxH sets the probe window's size.
	QJsonObject probe() const;
	bool probeAction(const QString &action);
	bool shot(const QString &png) const;
	// Tests: no API request of the screens is on the way (QmlApi::inFlight() == 0).
	bool probeIdle() const;
	// Tests: initial status + flags bootstrap finished.
	bool probeStartupDone() const;

private:
	ApiClient *api_;
	std::unique_ptr<QQmlApplicationEngine> engine_;
	QmlApi *qapi_ = nullptr;
	QmlTheme *theme_ = nullptr;
	QQuickWindow *win_ = nullptr;
	Mode mode_ = Mode::Normal;
	bool taskbarProps_ = false; // the window's taskbar id and relaunch values are set (taskbar_id.h); cleared at the end
	QJsonArray layoutRuns_;
	QJsonArray dragSamples_; // slowdrag: the slider sampled during a timed drag
};
