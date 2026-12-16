// SPDX-License-Identifier: GPL-3.0-or-later
#include "qml_studio.h"
#include "api_client.h"
#include "qml_bridge.h"
#include "qml_tasks.h"
#include "taskbar_id.h"
#include "startup_clock.h"
#include "theme.h"

#include <QCoreApplication>
#include <QDir>
#include <QGuiApplication>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QMetaMethod>
#include <QQmlApplicationEngine>
#include <QtQml/qqml.h>
#include <QQmlContext>
#include <QQuickItem>
#include <QQuickStyle>
#include <QQuickWindow>
#include <QThread>
#include <array>
#include "lag_monitor.h"
#include <QSet>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QSGRendererInterface>
#include <QWheelEvent>
#include <QKeySequence>
#include <QUrl>
#include <qpa/qwindowsysteminterface.h>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QPointer>
#include <QTimer>
#include <algorithm>
#include <cstdio>

QmlStudio::QmlStudio(ApiClient *api, QObject *parent) : QObject(parent), api_(api) {}

QmlStudio::~QmlStudio()
{
#ifdef Q_OS_WIN
	if (taskbarProps_ && win_) // Windows asks for the window's values to be removed before it is destroyed
		taskbarid::windowProps(reinterpret_cast<HWND>(win_->winId()), false, {}, {}, {});
#endif
	engine_.reset(); // the window and its preview surfaces go first; then the bridge objects they call
}

bool QmlStudio::begin(Mode mode)
{
	if (!load(mode))
		return false;
	reveal();
	return true;
}

bool QmlStudio::load(Mode mode)
{
	mode_ = mode;
	// Our own style on Basic, driven only by theme tokens (plan: Style). Basic needs no native style plugin.
	QQuickStyle::setStyle(QStringLiteral("Basic"));
	// Off screen (tests) the scene graph draws in software: no GPU, nothing reaches a screen. On screen: the default
	// (Direct3D 11 on Windows).
	if (mode == Mode::Probe)
		QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
	engine_ = std::make_unique<QQmlApplicationEngine>();
	// The packaged studio keeps the Qt Quick imports beside the exe (studio/qml); a dev build finds the kit's own.
	engine_->addImportPath(QCoreApplication::applicationDirPath() + QStringLiteral("/qml"));
	qapi_ = new QmlApi(api_, engine_.get(), this);
	theme_ = new QmlTheme(this);
	PreviewView::setApi(api_);
	qmlRegisterSingletonInstance("Ujwalam.Core", 1, 0, "Api", qapi_);
	qmlRegisterSingletonInstance("Ujwalam.Core", 1, 0, "Theme", theme_);
	qmlRegisterType<PreviewView>("Ujwalam.Core", 1, 0, "PreviewView");
	// The task panel's words and the tray come from C++ (taskbar.h, tray.h). Only a normal window
	// may put a tray icon or a notification on the screen; hidden and probe modes run the same tray unseen.
	qmlRegisterSingletonInstance("Ujwalam.Core", 1, 0, "TaskText", new QmlTaskText(this));
	qmlRegisterSingletonInstance("Ujwalam.Core", 1, 0, "Tray", new QmlTray(mode != Mode::Normal, this));
	engine_->addImageProvider(QStringLiteral("icon"), new IconProvider()); // the engine owns it
	engine_->rootContext()->setContextProperty(QStringLiteral("studioHidden"), mode == Mode::Hidden);
	// Never on a screen (hidden or probe): popups that sit at the window's edges (the task panel and notifications) are
	// drawn inside the window, since an offscreen screen is smaller than the window and would push a popup window inward.
	engine_->rootContext()->setContextProperty(QStringLiteral("studioUnseen"), mode != Mode::Normal);
	startupclock::mark("engine");
	engine_->loadFromModule("Ujwalam.Studio", "Main");
	startupclock::mark("qml");
	const QList<QObject *> roots = engine_->rootObjects();
	win_ = roots.isEmpty() ? nullptr : qobject_cast<QQuickWindow *>(roots.first());
	if (!win_) {
		std::fprintf(stderr, "studio: the QML window did not load (see the studio log)\n");
		return false;
	}
	return true;
}

void QmlStudio::reveal()
{
	const Mode mode = mode_;
	switch (mode) {
	case Mode::Normal: // a normal window on the main display, activated like any app the user starts (D316)
		win_->show();
		win_->raise();
		win_->requestActivate();
		break;
	case Mode::Hidden: // a native handle without a show: the host's headless rule needs a hidden top-level parent
		win_->setFlag(Qt::WindowDoesNotAcceptFocus, true);
		win_->resize(1600, 900);
		win_->create();
		break;
	case Mode::Probe: { // the offscreen platform: "shown" so bindings and layouts run, never on a screen
		int pw = 1600, ph = 900;
		const QStringList sz = qEnvironmentVariable("UJWALAM_STUDIO_PROBE_SIZE").split(QLatin1Char('x'));
		if (sz.size() == 2 && sz[0].toInt() >= 640 && sz[1].toInt() >= 400) { // a smaller or larger window, to see how the layout copes
			pw = sz[0].toInt();
			ph = sz[1].toInt();
		}
		win_->resize(pw, ph);
		win_->show();
		break;
	}
	}
#ifdef Q_OS_WIN
	if (mode != Mode::Probe) { // a real native window: same taskbar button as the pinned shortcut; pinning it pins the launcher
		std::wstring exe;
		const std::wstring cmd = taskbarid::relaunchCommand(&exe);
		taskbarProps_ = taskbarid::windowProps(reinterpret_cast<HWND>(win_->winId()), true, cmd, L"Ujwalam", exe.empty() ? std::wstring() : exe + L",0");
		std::printf("studio taskbar: id %ls, window %s, relaunch %s\n", taskbarid::kId, taskbarProps_ ? "set" : "NOT set", cmd.empty() ? "none (not started by ujwalam-start.exe)" : "launcher");
		std::fflush(stdout);
	}
#endif
	startupclock::mark("shown");
	// The first frame on screen is one of the two ends of the start-up line.
	connect(win_, &QQuickWindow::frameSwapped, this, []() { startupclock::finishOnce("frame"); }, Qt::SingleShotConnection);
	// D432: the frame steps that run on the GUI thread (polish = layouts, sync, render: all of them on the probe's software
	// loop; polish only on the threaded loop of a real screen) mark themselves for the lag monitor. Steps on the render
	// thread are not marked (the monitor is GUI-thread only).
	{
		auto gui = [](QObject *o) { return QThread::currentThread() == o->thread(); };
		auto t = std::make_shared<std::array<qint64, 3>>(std::array<qint64, 3>{-1, -1, -1}); // after animating, before sync, before render
		QQuickWindow *w = win_;
		connect(win_, &QQuickWindow::afterAnimating, this, [t]() { (*t)[0] = lagmon::now(); }, Qt::DirectConnection);
		connect(win_, &QQuickWindow::beforeSynchronizing, this, [t, w, gui]() {
			if (!gui(w)) return;
			const qint64 n = lagmon::now();
			if ((*t)[0] >= 0) lagmon::record(QStringLiteral("frame polish"), (*t)[0], n);
			(*t)[0] = -1;
			(*t)[1] = n;
		}, Qt::DirectConnection);
		connect(win_, &QQuickWindow::beforeRendering, this, [t, w, gui]() {
			if (!gui(w)) return;
			const qint64 n = lagmon::now();
			if ((*t)[1] >= 0) lagmon::record(QStringLiteral("frame sync"), (*t)[1], n);
			(*t)[1] = -1;
			(*t)[2] = n;
		}, Qt::DirectConnection);
		connect(win_, &QQuickWindow::afterRendering, this, [t, w, gui]() {
			if (!gui(w)) return;
			if ((*t)[2] >= 0) lagmon::record(QStringLiteral("frame render"), (*t)[2], lagmon::now());
			(*t)[2] = -1;
		}, Qt::DirectConnection);
	}
	QMetaObject::invokeMethod(win_, "start");
}

void QmlStudio::swapClose()
{
	std::printf("studio swap: closing for an update (host and outputs keep running)\n");
	std::fflush(stdout);
	QCoreApplication::exit(kSwapExitCode);
}

void QmlStudio::close()
{
	if (win_)
		win_->close(); // onClosing in Main.qml asks about running tasks, as the widget closeEvent does
}

namespace {
QJsonValue jsonOf(const QVariant &v)
{
	if (v.metaType().id() == qMetaTypeId<QJSValue>())
		return QJsonValue::fromVariant(v.value<QJSValue>().toVariant(QJSValue::ConvertJSObjects));
	return QJsonValue::fromVariant(v);
}

// The QObject children and, for an item, its visual children (a list's delegates and a window's content are reached
// through either, depending on how they were made); each object once. A popup or dialog is no item: its header,
// content and footer are reached through those properties (the same names a window's content item uses).
QList<QObject *> kids(const QObject *o)
{
	QList<QObject *> k = o->children();
	if (const auto *it = qobject_cast<const QQuickItem *>(o))
		for (QQuickItem *c : it->childItems())
			if (!k.contains(c))
				k.append(c);
	if (const auto *w = qobject_cast<const QQuickWindow *>(o); w && !k.contains(w->contentItem()))
		k.append(w->contentItem());
	if (!qobject_cast<const QQuickItem *>(o)) // an item's own content item is among its child items already
		for (const char *p : {"header", "contentItem", "footer"})
			if (QObject *c = o->property(p).value<QObject *>(); c && !k.contains(c))
				k.append(c);
	return k;
}

void collect(const QObject *o, QJsonArray &out, QSet<const QObject *> &seen)
{
	for (const QObject *c : kids(o)) {
		if (seen.contains(c))
			continue;
		seen.insert(c);
		// 4000: the Looks pages (D517 L5) pushed the Settings dialog past 2000 named items and the later pages fell off the list
		if (!c->objectName().isEmpty() && out.size() < 4000) {
			QJsonObject n;
			n.insert(QStringLiteral("name"), c->objectName());
			n.insert(QStringLiteral("type"), QString::fromLatin1(c->metaObject()->className()).section(QLatin1Char('_'), 0, 0));
			for (const char *p : {"text", "checked", "enabled", "value", "visible", "opened", "toolTipText", "look", "loop"}) {
				const QVariant v = c->property(p);
				if (v.isValid())
					n.insert(QLatin1String(p), jsonOf(v));
			}
			if (const auto *it = qobject_cast<const QQuickItem *>(c)) {
				const QRectF r = it->mapRectToScene(it->boundingRect());
				n.insert(QStringLiteral("rect"), QJsonArray{qRound(r.x()), qRound(r.y()), qRound(r.width()), qRound(r.height())});
			}
			out.append(n);
		}
		collect(c, out, seen);
	}
}

// Each object once, as in collect(): a popup and its item reach each other, so a walk without the set never ends.
QObject *findNamed(QObject *root, const QString &name, QSet<const QObject *> &seen)
{
	if (!root || seen.contains(root))
		return nullptr;
	seen.insert(root);
	if (root->objectName() == name)
		return root;
	for (QObject *c : kids(root))
		if (QObject *f = findNamed(c, name, seen))
			return f;
	return nullptr;
}

QObject *findNamed(QObject *root, const QString &name)
{
	QSet<const QObject *> seen;
	return findNamed(root, name, seen);
}

// ---- layout check (D389) ----
// What a person would call broken: an item cut off or hanging outside the area that clips it, text that does not fit its box
// and has no elide, and two sibling controls drawn over each other. Items are judged by what is drawn: visible, opaque,
// with a size. A subtree can opt out with the property layoutIgnore (shadows, focus rings, decoration that is meant to
// reach past its parent).
bool isTextItem(const QObject *o) { return o->inherits("QQuickText"); }
bool isControlItem(const QObject *o) { return !o->inherits("QQuickScrollBar") && !o->inherits("QQuickScrollIndicator") && (o->inherits("QQuickControl") || o->inherits("QQuickTextInput") || o->inherits("QQuickTextEdit")); }

bool drawn(const QQuickItem *it)
{
	if (it->inherits("QQuickPlaceholderText")) // internal to a text field, sized by it
		return false;
	for (const QQuickItem *a = it; a; a = a->parentItem()) {
		if (!a->isVisible() || a->opacity() < 0.05 || a->property("layoutIgnore").toBool())
			return false;
	}
	return it->width() >= 1 && it->height() >= 1;
}

QString pathOf(const QQuickItem *it)
{
	QStringList parts;
	for (const QQuickItem *a = it; a && parts.size() < 7; a = a->parentItem()) {
		QString n = a->objectName();
		if (n.isEmpty())
			n = QString::fromLatin1(a->metaObject()->className()).section(QLatin1Char('_'), 0, 0);
		parts.prepend(n);
	}
	QString lead;
	if (isTextItem(it) || isControlItem(it)) {
		const QString t = it->property("text").toString().simplified().left(40);
		if (!t.isEmpty())
			lead = QStringLiteral(" \"%1\"").arg(t);
	}
	return parts.join(QLatin1Char('>')) + lead;
}

// The Flickable whose content item holds this item (or an ancestor of it), if any.
const QQuickItem *flickableOf(const QQuickItem *it)
{
	for (const QQuickItem *a = it; a && a->parentItem(); a = a->parentItem())
		if (a->parentItem()->inherits("QQuickFlickable") && a->parentItem()->property("contentItem").value<QObject *>() == a)
			return a->parentItem();
	return nullptr;
}

void checkItem(QQuickItem *it, QJsonArray &out)
{
	QQuickItem *parent = it->parentItem();
	if (!parent || !drawn(it))
		return;
	const bool leaf = isTextItem(it) || isControlItem(it);
	auto add = [&](const char *kind, const QString &what) {
		if (out.size() < 400)
			out.append(QJsonObject{{QStringLiteral("kind"), QLatin1String(kind)}, {QStringLiteral("item"), pathOf(it)}, {QStringLiteral("what"), what}});
	};
	const QRectF own = it->boundingRect();
	// 1. outside the area that clips it (each ancestor that clips), or, for text and controls, outside its parent
	const QQuickItem *flick = flickableOf(it);
	bool passedFlick = false; // above the Flickable the content may sit past the bottom: it scrolls
	bool surfaceDone = false; // only the nearest drawn surface (a filled or edged Rectangle, or a control) is compared
	for (QQuickItem *a = parent; a; a = a->parentItem()) {
		if (a == flick)
			passedFlick = true;
		const bool clips = a->clip();
		bool surface = false;
		if (leaf && !surfaceDone && a->width() > 0 && a->height() > 0 && !a->inherits("QQuickFlickable")) {
			if (a->inherits("QQuickControl")) {
				surface = true;
			} else if (a->inherits("QQuickRectangle")) {
				const QObject *border = a->property("border").value<QObject *>();
				surface = a->property("color").value<QColor>().alphaF() > 0.05 || (border && border->property("width").toDouble() > 0);
			}
		}
		if (surface)
			surfaceDone = true;
		const bool direct = surface;
		if (!clips && !direct)
			continue;
		if (a->inherits("QQuickFlickable") && a->property("contentItem").value<QObject *>() == it)
			continue;
		const QRectF r = a->mapRectFromItem(it, own);
		const QRectF box = a->boundingRect();
		const double tol = 1.5;
		const bool offX = r.left() < box.left() - tol || r.right() > box.right() + tol;
		const bool offY = !passedFlick && (r.top() < box.top() - tol || r.bottom() > box.bottom() + tol);
		if (offX || offY) {
			add("outside", QStringLiteral("%1 by %2 at %3,%4 in a %5 of %6 by %7").arg(qRound(r.width())).arg(qRound(r.height())).arg(qRound(r.x())).arg(qRound(r.y()))
				.arg(clips ? QStringLiteral("clipped area") : QStringLiteral("parent")).arg(qRound(box.width())).arg(qRound(box.height())));
			break;
		}
	}
	// 2. text wider than its box, not elided and not wrapped; wrapped text taller than its box
	if (isTextItem(it)) {
		const double cw = it->property("contentWidth").toDouble(), ch = it->property("contentHeight").toDouble();
		const int elide = it->property("elide").toInt();   // Text.ElideNone = 0
		const int wrap = it->property("wrapMode").toInt(); // Text.NoWrap = 0
		if (wrap == 0 && elide == 0 && cw > it->width() + 1.5)
			add("clipped-text", QStringLiteral("needs %1 px, has %2").arg(qRound(cw)).arg(qRound(it->width())));
		else if (wrap != 0 && ch > it->height() + 1.5)
			add("clipped-text", QStringLiteral("wrapped text needs %1 px, has %2").arg(qRound(ch)).arg(qRound(it->height())));
	}
}

struct Leaf {
	QQuickItem *item;
	QRectF seen; // what shows of it, in its window's coordinates: its box cut by every clipping ancestor
	bool popup;  // inside a popup (an overlay: it is meant to cover what is behind)
};

// The box of a text or control as it shows (in window coordinates), or an empty rect when a clip hides all of it.
QRectF shownRect(const QQuickItem *it, bool *popup)
{
	QRectF r = it->mapRectToScene(it->boundingRect());
	*popup = false;
	for (const QQuickItem *a = it->parentItem(); a; a = a->parentItem()) {
		if (a->clip())
			r = r.intersected(a->mapRectToScene(a->boundingRect()));
		if (a->inherits("QQuickOverlay"))
			*popup = true;
	}
	return r;
}

void walkLayout(const QObject *o, QJsonArray &out, QSet<const QObject *> &seen, QList<Leaf> &leaves)
{
	for (const QObject *c : kids(o)) {
		if (seen.contains(c))
			continue;
		seen.insert(c);
		if (auto *it = const_cast<QQuickItem *>(qobject_cast<const QQuickItem *>(c))) {
			checkItem(it, out);
			if ((isTextItem(it) || isControlItem(it)) && drawn(it) && it->width() > 2 && it->height() > 2) {
				bool popup = false;
				const QRectF r = shownRect(it, &popup);
				if (r.width() > 2 && r.height() > 2)
					leaves.append({it, r, popup});
			}
		}
		walkLayout(c, out, seen, leaves);
	}
}

// Two texts or controls drawn over each other (neither inside the other), and text or controls that hang outside their window.
void checkLeaves(const QList<Leaf> &leaves, QJsonArray &out)
{
	for (const Leaf &l : leaves) {
		const QRectF win(0, 0, l.item->window() ? l.item->window()->width() : 0, l.item->window() ? l.item->window()->height() : 0);
		const QQuickItem *fl = flickableOf(l.item);
		if (!l.popup && win.width() > 0 && !fl && (l.seen.left() < -1.5 || l.seen.top() < -1.5 || l.seen.right() > win.right() + 1.5 || l.seen.bottom() > win.bottom() + 1.5) && out.size() < 400)
			out.append(QJsonObject{{QStringLiteral("kind"), QStringLiteral("outside-window")}, {QStringLiteral("item"), pathOf(l.item)},
					       {QStringLiteral("what"), QStringLiteral("shows %1 by %2 at %3,%4 in a window of %5 by %6").arg(qRound(l.seen.width())).arg(qRound(l.seen.height())).arg(qRound(l.seen.x())).arg(qRound(l.seen.y())).arg(qRound(win.width())).arg(qRound(win.height()))}});
	}
	for (int i = 0; i < leaves.size(); ++i)
		for (int j = i + 1; j < leaves.size(); ++j) {
			const Leaf &a = leaves[i], &b = leaves[j];
			if (a.popup != b.popup || a.item->window() != b.item->window() || a.item->isAncestorOf(b.item) || b.item->isAncestorOf(a.item))
				continue;
			const QRectF x = a.seen.intersected(b.seen);
			if (x.width() > 3 && x.height() > 3 && out.size() < 400)
				out.append(QJsonObject{{QStringLiteral("kind"), QStringLiteral("intersect")}, {QStringLiteral("item"), pathOf(a.item)},
						       {QStringLiteral("what"), QStringLiteral("overlaps %1 by %2 by %3 px").arg(pathOf(b.item)).arg(qRound(x.width())).arg(qRound(x.height()))}});
		}
}
} // namespace

QJsonObject QmlStudio::probe() const
{
	QJsonObject o;
	o.insert(QStringLiteral("ui"), QStringLiteral("qml"));
	o.insert(QStringLiteral("theme"), theme::currentId());
	if (!win_)
		return o;
	QJsonArray tree;
	QSet<const QObject *> seen;
	collect(win_, tree, seen);
	o.insert(QStringLiteral("tree"), tree);
	QVariant state;
	if (QMetaObject::invokeMethod(win_, "probeState", Q_RETURN_ARG(QVariant, state)))
		o.insert(QStringLiteral("state"), jsonOf(state));
	o.insert(QStringLiteral("size"), QJsonArray{win_->width(), win_->height()});
	// D471 (HP6): every Qt Quick item that exists now (named or not, shown or hidden): decoration cost in plain vs full
	o.insert(QStringLiteral("itemCount"), int(win_->findChildren<QQuickItem *>().size()));
	if (!layoutRuns_.isEmpty())
		o.insert(QStringLiteral("layout"), layoutRuns_);
	if (!dragSamples_.isEmpty())
		o.insert(QStringLiteral("drag"), dragSamples_);
	return o;
}

bool QmlStudio::probeAction(const QString &action)
{
	if (action.startsWith(QStringLiteral("layout-check:"))) { // layout-check:<label>: what is cut off, hanging out or overlapping now
		if (!win_)
			return false;
		QJsonArray issues;
		QSet<const QObject *> seen;
		QList<Leaf> leaves;
		walkLayout(win_, issues, seen, leaves);
		checkLeaves(leaves, issues);
		layoutRuns_.append(QJsonObject{{QStringLiteral("label"), action.mid(13)}, {QStringLiteral("size"), QJsonArray{win_->width(), win_->height()}}, {QStringLiteral("issues"), issues}});
		return true;
	}
	if (action.startsWith(QStringLiteral("theme:")) || action.startsWith(QStringLiteral("effects:")))
		return theme::probeAction(action);
	if (action.startsWith(QStringLiteral("focus:"))) { // focus:<objectName>: give keyboard focus to a field/control
		auto *item = qobject_cast<QQuickItem *>(findNamed(win_, action.mid(6)));
		if (!item || !item->isVisible() || !item->isEnabled())
			return false;
		win_->requestActivate();
		QCoreApplication::processEvents();
		item->forceActiveFocus();
		QCoreApplication::processEvents();
		return item->hasActiveFocus();
	}
	if (action.startsWith(QStringLiteral("type:"))) { // type:<objectName>=<text>: a text field's whole text, as typed
		const qsizetype eq = action.indexOf(QLatin1Char('='));
		QObject *t = eq > 5 ? findNamed(win_, action.mid(5, eq - 5)) : nullptr;
		return t && t->property("enabled").toBool() && t->setProperty("text", action.mid(eq + 1));
	}
	if (action.startsWith(QStringLiteral("chord:"))) {
		// chord:<keys>[:<text, percent-encoded>[:<objectName>]]: a key combination as the keyboard sends it. The window's
		// shortcuts (Shortcut items) get it first, through the same shortcut map a real key press goes through; if none
		// takes it, the key press with its text goes to the focused item. <objectName> gets the focus first. Models AltGr
		// on German, Polish or French keyboards: Ctrl+Alt+2 with the text "²" (W1 review).
		const QStringList p = action.split(QLatin1Char(':'));
		const QKeySequence ks = QKeySequence::fromString(p.value(1), QKeySequence::PortableText);
		if (!win_ || ks.isEmpty())
			return false;
		const QString text = QUrl::fromPercentEncoding(p.value(2).toUtf8());
		if (!p.value(3).isEmpty()) {
			auto *item = qobject_cast<QQuickItem *>(findNamed(win_, p.mid(3).join(QLatin1Char(':'))));
			if (!item || !item->isVisible() || !item->isEnabled())
				return false;
			win_->requestActivate();
			QCoreApplication::processEvents();
			item->forceActiveFocus();
		}
		const QKeyCombination kc = ks[0];
		if (QWindowSystemInterface::handleShortcutEvent(win_, 0, int(kc.key()), kc.keyboardModifiers(), 0, 0, 0, text))
			return true;
		for (QEvent::Type t : {QEvent::KeyPress, QEvent::KeyRelease}) {
			QKeyEvent ev(t, int(kc.key()), kc.keyboardModifiers(), text);
			QCoreApplication::sendEvent(win_, &ev);
		}
		return true;
	}
	if (action.startsWith(QStringLiteral("wheel:"))) { // wheel:<notches>:<focus|nofocus>:<objectName>: mouse wheel over its centre
		const QStringList p = action.split(QLatin1Char(':'));
		auto *item = p.size() >= 4 ? qobject_cast<QQuickItem *>(findNamed(win_, p.mid(3).join(QLatin1Char(':')))) : nullptr;
		if (!item || !item->isVisible() || !item->isEnabled())
			return false;
		if (p[2] == QStringLiteral("focus")) { // as a click on it would: the window active, the item with focus
			win_->requestActivate();
			QCoreApplication::processEvents();
			item->forceActiveFocus();
		}
		const QPointF at = item->mapToScene(QPointF(item->width() / 2, item->height() / 2));
		QWheelEvent ev(at, win_->mapToGlobal(at), QPoint(), QPoint(0, 120 * p[1].toInt()), Qt::NoButton, Qt::NoModifier, Qt::NoScrollPhase, false);
		QCoreApplication::sendEvent(win_, &ev);
		return true;
	}
	if (action.startsWith(QStringLiteral("slowdrag:"))) {
		// slowdrag:<from>~<to>:<ms>[/<moves>]:<objectName>: a press, <moves> moves (40) spread over <ms> with the event loop running (meter polls
		// and host replies come in between), then the release. The slider is sampled after every move into "drag".
		const QStringList p = action.split(QLatin1Char(':'));
		QPointer<QQuickItem> item = p.size() >= 4 ? qobject_cast<QQuickItem *>(findNamed(win_, p.mid(3).join(QLatin1Char(':')))) : nullptr;
		const QStringList f = p.size() >= 4 ? p[1].split(QLatin1Char('~')) : QStringList();
		if (!item || !item->isVisible() || !item->isEnabled() || f.size() != 2)
			return false;
		const QString name = p.mid(3).join(QLatin1Char(':'));
		const QStringList t = p[2].split(QLatin1Char('/')); // <ms>[/<moves>]
		const int ms = std::max(100, t[0].toInt()), steps = t.size() > 1 ? std::clamp(t[1].toInt(), 1, 200) : 40;
		auto at = [&item](double frac) {
			const auto *h = item->property("handle").value<QQuickItem *>();
			const double x = item->property("leftPadding").toDouble() + (h ? h->width() / 2 : 0) +
					 frac * (item->property("availableWidth").toDouble() - (h ? h->width() : 0));
			return item->mapToScene(QPointF(x, item->height() / 2));
		};
		auto send = [this](QEvent::Type t, QPointF pos, Qt::MouseButton b, Qt::MouseButtons bs) {
			QMouseEvent ev(t, pos, pos, win_->mapToGlobal(pos), b, bs, Qt::NoModifier);
			QCoreApplication::sendEvent(win_, &ev);
		};
		QElapsedTimer clock;
		clock.start();
		auto sample = [&](const char *what) {
			QObject *now = findNamed(win_, name);
			QJsonObject s{{QStringLiteral("t"), clock.elapsed()}, {QStringLiteral("at"), QString::fromLatin1(what)},
				      {QStringLiteral("same"), now == item.data()}};
			if (item) {
				s.insert(QStringLiteral("value"), item->property("value").toDouble());
				s.insert(QStringLiteral("pressed"), item->property("pressed").toBool());
				s.insert(QStringLiteral("enabled"), item->isEnabled());
				if (const auto *h = item->property("handle").value<QQuickItem *>())
					s.insert(QStringLiteral("handleX"), h->x());
				if (QObject *vs = item->parent())
					s.insert(QStringLiteral("owner"), vs->property("value").toDouble());
				s.insert(QStringLiteral("sceneX"), item->mapToScene(QPointF(0, 0)).x());
			}
			for (QQuickItem *a = item ? item->parentItem() : nullptr; a; a = a->parentItem()) // the list it scrolls in
				if (a->property("contentX").isValid() && a->property("interactive").isValid()) {
					s.insert(QStringLiteral("contentX"), a->property("contentX").toDouble());
					s.insert(QStringLiteral("flicking"), a->property("moving").toBool());
					s.insert(QStringLiteral("listInteractive"), a->property("interactive").toBool() && a->property("contentWidth").toDouble() > a->width());
					break;
				}
			dragSamples_.append(s);
		};
		const QPointF start = at(f[0].toDouble()), end = at(f[1].toDouble());
		send(QEvent::MouseButtonPress, start, Qt::LeftButton, Qt::LeftButton);
		sample("press");
		for (int i = 1; i <= steps; i++) {
			QEventLoop loop;
			QTimer::singleShot(ms / steps, &loop, &QEventLoop::quit);
			loop.exec();
			if (!item)
				break;
			send(QEvent::MouseMove, start + (end - start) * (double(i) / steps), Qt::NoButton, Qt::LeftButton);
			sample("move");
		}
		send(QEvent::MouseButtonRelease, end, Qt::LeftButton, Qt::NoButton);
		sample("release");
		return true;
	}
	if (action.startsWith(QStringLiteral("drag:"))) {
		// drag:<from>[~<to>]:<objectName>: a real left press at a fraction of the item's track, an optional hold and drag to
		// the second fraction, then the release (the shared slider's click jump and its one change on release, D330).
		const QStringList p = action.split(QLatin1Char(':'));
		auto *item = p.size() >= 3 ? qobject_cast<QQuickItem *>(findNamed(win_, p.mid(2).join(QLatin1Char(':')))) : nullptr;
		if (!item || !item->isVisible() || !item->isEnabled())
			return false;
		const QStringList f = p[1].split(QLatin1Char('~'));
		auto at = [item](double frac) { // on a Slider the handle's centre at that position; else the width
			double x = frac * item->width();
			const auto *h = item->property("handle").value<QQuickItem *>();
			const QVariant avail = item->property("availableWidth");
			if (h && avail.isValid())
				x = item->property("leftPadding").toDouble() + h->width() / 2 + frac * (avail.toDouble() - h->width());
			return item->mapToScene(QPointF(x, item->height() / 2));
		};
		auto send = [this](QEvent::Type t, QPointF pos, Qt::MouseButton b, Qt::MouseButtons bs) {
			QMouseEvent ev(t, pos, pos, win_->mapToGlobal(pos), b, bs, Qt::NoModifier);
			QCoreApplication::sendEvent(win_, &ev);
			QCoreApplication::processEvents();
		};
		QPointF pos = at(f[0].toDouble());
		send(QEvent::MouseButtonPress, pos, Qt::LeftButton, Qt::LeftButton);
		if (f.size() > 1) {
			const QPointF end = at(f[1].toDouble());
			for (int i = 1; i <= 8; i++) // held: several moves, as a hand drags
				send(QEvent::MouseMove, pos + (end - pos) * (i / 8.0), Qt::NoButton, Qt::LeftButton);
			pos = end;
		}
		send(QEvent::MouseButtonRelease, pos, Qt::LeftButton, Qt::NoButton);
		return true;
	}
	// key:<Right|Left|Up|Down|PageUp|PageDown>:<objectName>: focus that item, then the key. Only when the last part names
	// an item: the window keys (key:Ctrl+Z, key:Right, key:Right:3) stay with Main.qml probeAction below.
	const QStringList kp = action.split(QLatin1Char(':'));
	QQuickItem *keyItem = action.startsWith(QStringLiteral("key:")) && kp.size() >= 3
		? qobject_cast<QQuickItem *>(findNamed(win_, kp.mid(2).join(QLatin1Char(':')))) : nullptr;
	if (keyItem) {
		const QStringList &p = kp;
		auto *item = keyItem;
		static const QHash<QString, int> keys{{QStringLiteral("Right"), Qt::Key_Right}, {QStringLiteral("Left"), Qt::Key_Left},
			{QStringLiteral("Up"), Qt::Key_Up}, {QStringLiteral("Down"), Qt::Key_Down}, {QStringLiteral("PageUp"), Qt::Key_PageUp},
			{QStringLiteral("PageDown"), Qt::Key_PageDown}};
		if (!item->isVisible() || !item->isEnabled() || !keys.contains(p[1]))
			return false;
		win_->requestActivate();
		QCoreApplication::processEvents();
		item->forceActiveFocus();
		for (QEvent::Type t : {QEvent::KeyPress, QEvent::KeyRelease}) {
			QKeyEvent ev(t, keys.value(p[1]), Qt::NoModifier);
			QCoreApplication::sendEvent(win_, &ev);
		}
		return true;
	}
	if (!action.startsWith(QStringLiteral("click:"))) {
		// settings-*and other window actions live in Main.qml (probeAction), named as on the widget studio.
		QVariant done;
		return win_ && QMetaObject::invokeMethod(win_, "probeAction", Q_RETURN_ARG(QVariant, done), Q_ARG(QVariant, action)) && done.toBool();
	}
	QObject *t = findNamed(win_, action.mid(6));
	if (!t || !t->property("enabled").toBool())
		return false;
	// A Qt Quick Controls button: click() toggles a checkable one and emits clicked, as a real click does.
	if (t->metaObject()->indexOfMethod("click()") >= 0)
		return QMetaObject::invokeMethod(t, "click");
	return t->metaObject()->indexOfSignal("clicked()") >= 0 && QMetaObject::invokeMethod(t, "clicked");
}

// idle: no request in flight and no page still following a job it started (the window's probeBusy, e.g. Connect again)
bool QmlStudio::probeIdle() const { return (!qapi_ || qapi_->inFlight() == 0) && !(win_ && win_->property("probeBusy").toBool()); }
bool QmlStudio::probeStartupDone() const { return qapi_ && qapi_->startupDone(); }

bool QmlStudio::shot(const QString &png) const
{
	if (!win_ || !win_->grabWindow().save(png, "PNG"))
		return false;
	// Every other open studio window or popup (Edit output is a Popup.Window, a window of its own that a grab of the
	// main window never shows): <name>-win2.png, <name>-win3.png ... Each is a separate offscreen surface, never on a screen.
	int n = 2;
	for (QWindow *w : QGuiApplication::allWindows()) {
		auto *q = qobject_cast<QQuickWindow *>(w);
		if (!q || q == win_ || !q->isVisible() || q->width() < 2 || q->height() < 2)
			continue;
		const QImage img = q->grabWindow();
		if (!img.isNull())
			img.save(QStringLiteral("%1-win%2.png").arg(png.left(png.size() - 4)).arg(n++), "PNG");
	}
	return true;
}
