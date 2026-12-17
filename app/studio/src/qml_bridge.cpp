// SPDX-License-Identifier: GPL-3.0-or-later
#include "qml_bridge.h"
#include "startup_clock.h"
#include "api_client.h"
#include "fx_types.h"
#include "icons.h"
#include "motion.h"
#include "theme.h"
#include "lag_monitor.h"

#include <QClipboard>
#include <QColorDialog>
#include <QDesktopServices>
#include <QFile>
#include <QFileDialog>
#include <QGuiApplication>
#include <QJSEngine>
#include <QJsonArray>
#include <QJsonDocument>
#include <QPainter>
#include <QQuickItem>
#include <QQuickWindow>
#include <QRegularExpression>
#include <QUrl>
#include <algorithm>
#include <cmath>
#include <cstdio>
#ifdef Q_OS_WIN
#include <windows.h>
#endif

// ---- Api ----

QmlApi::QmlApi(ApiClient *api, QJSEngine *engine, QObject *parent) : QObject(parent), api_(api), engine_(engine) {}

// Counted down after the callback, so a request the callback sends next keeps the count above 0 in between.
void QmlApi::reply(const QString &what, QJSValue done, bool ok, const QJsonObject &body, const QString &err)
{
	if (done.isCallable()) {
		lagmon::Scope timed(what); // D432: a long callback (a big answer applied to the screens) names itself in a gap
		QJSValue js;
		{
			lagmon::Scope conv(QStringLiteral("toJs ") + what);
			js = engine_->toScriptValue(body);
		}
		const QJSValue r = done.call({QJSValue(ok), js, QJSValue(err)});
		if (r.isError())
			qWarning("qml: callback error: %s", qPrintable(r.toString()));
	}
	inFlight_--;
}

static QJsonObject toObject(const QJSValue &v)
{
	if (!v.isObject())
		return {};
	return QJsonObject::fromVariantMap(v.toVariant(QJSValue::ConvertJSObjects).toMap());
}

void QmlApi::get(const QString &route, const QJSValue &done, int timeoutMs)
{
	inFlight_++;
	api_->get(route, [this, done, route](bool ok, const QJsonObject &b, const QString &e) {
		// Start-up line (startup_clock.h): the first status answer, then the first flags answer (the saved look applies).
		if (route == QLatin1String("ui/api/status"))
			startupclock::markOnce("status");
		else if (route == QLatin1String("ui/api/flags"))
			startupclock::finishOnce("flags");
		reply(route, done, ok, b, e);
		if (route == QLatin1String("ui/api/status"))
			gotStatus_ = true;
		else if (route == QLatin1String("ui/api/flags"))
			gotFlags_ = true;
	}, timeoutMs);
}

void QmlApi::post(const QString &route, const QJSValue &body, const QJSValue &done, int timeoutMs)
{
	inFlight_++;
	api_->post(route, toObject(body), [this, done, route](bool ok, const QJsonObject &b, const QString &e) { reply(QStringLiteral("POST ") + route, done, ok, b, e); }, timeoutMs);
}

void QmlApi::host(const QString &method, const QJSValue &params, const QJSValue &done, int timeoutMs)
{
	inFlight_++;
	api_->host(method, toObject(params), [this, done, method](bool ok, const QJsonObject &b, const QString &e) { reply(QStringLiteral("host ") + method, done, ok, b, e); }, timeoutMs);
}

void QmlApi::log(const QString &line)
{
	std::printf("%s\n", qUtf8Printable(line.left(2000)));
	std::fflush(stdout);
}

QString QmlApi::chooseFolder(const QString &title, const QString &start) const
{
	return QFileDialog::getExistingDirectory(nullptr, title, start);
}

QString QmlApi::chooseImage(const QString &title) const
{
	if (qEnvironmentVariable("UJWALAM_HEADLESS") == QStringLiteral("1"))
		return QString();
	return QFileDialog::getOpenFileName(nullptr, title, QString(), QStringLiteral("Pictures (*.png *.jpg *.jpeg)"));
}

void QmlApi::copyText(const QString &text) const
{
	QGuiApplication::clipboard()->setText(text);
}

QString QmlApi::openLink(const QString &url) const
{
	const QUrl u(url, QUrl::StrictMode);
	if (!u.isValid() || u.scheme() != QStringLiteral("https") || u.host() != QStringLiteral("github.com"))
		return QStringLiteral("refused");
	if (qEnvironmentVariable("UJWALAM_HEADLESS") == QStringLiteral("1")) // tests: no browser ever opens
		return QStringLiteral("headless");
	return QDesktopServices::openUrl(u) ? QStringLiteral("opened") : QStringLiteral("failed");
}

QString QmlApi::openElementsPreview(const QString &url) const
{
	const QUrl u(url, QUrl::StrictMode);
	const QString q = u.query(QUrl::FullyEncoded);
	if (!u.isValid() || u.scheme() != QStringLiteral("http") || u.host() != QStringLiteral("127.0.0.1") || u.port() < 1 ||
	    u.path() != QStringLiteral("/overlays/ujwalam-elements/index.html") || !u.userInfo().isEmpty() || u.hasFragment() ||
	    (q != QStringLiteral("canvas=h&preview=1") && q != QStringLiteral("canvas=v&preview=1")))
		return QStringLiteral("refused");
	if (qEnvironmentVariable("UJWALAM_HEADLESS") == QStringLiteral("1")) // tests: no browser ever opens
		return QStringLiteral("headless");
	return QDesktopServices::openUrl(u) ? QStringLiteral("opened") : QStringLiteral("failed");
}

QString QmlApi::openOverlayPreview(const QString &url) const
{
	// Settings previews while the studio runs (2026-12-13): one Ujwalam overlay page with a preview query, on loopback only.
	// The query is built by the studio server (ui/api/overlay-preview): letters, digits and _ = & . , - only, and %XX
	// escapes (a look's comma lists come encoded as %2C).
	static const QRegularExpression pathRe(QStringLiteral("^/overlays/ujwalam-[a-z0-9-]{1,40}/index\\.html$"));
	static const QRegularExpression queryRe(QStringLiteral("^(?:[A-Za-z0-9_=&.,-]|%[0-9A-Fa-f]{2})*$"));
	const QUrl u(url, QUrl::StrictMode);
	const QString q = u.query(QUrl::FullyEncoded);
	if (!u.isValid() || u.scheme() != QStringLiteral("http") || u.host() != QStringLiteral("127.0.0.1") || u.port() < 1 ||
	    !u.userInfo().isEmpty() || u.hasFragment() || !pathRe.match(u.path(QUrl::FullyEncoded)).hasMatch() ||
	    q.size() > 8192 || !queryRe.match(q).hasMatch())
		return QStringLiteral("refused");
	if (qEnvironmentVariable("UJWALAM_HEADLESS") == QStringLiteral("1")) // tests: no browser ever opens
		return QStringLiteral("headless");
	return QDesktopServices::openUrl(u) ? QStringLiteral("opened") : QStringLiteral("failed");
}

QString QmlApi::chooseColour(const QString &start) const
{
	if (qEnvironmentVariable("UJWALAM_HEADLESS") == QStringLiteral("1"))
		return QString();
	const QColor c = QColorDialog::getColor(QColor(start), nullptr, QStringLiteral("Pick a colour"));
	return c.isValid() ? c.name() : QString();
}

namespace {
void namedRects(const QQuickItem *it, const QStringList &names, QRectF clip, QRectF &out)
{
	if (!it->isVisible() || it->opacity() <= 0)
		return;
	const QRectF r = it->mapRectToScene(it->boundingRect());
	if (it->clip())
		clip = clip.intersected(r);
	if (names.contains(it->objectName())) {
		const QRectF shown = r.intersected(clip);
		if (shown.width() >= 6 && shown.height() >= 6)
			out = out.united(shown);
	}
	for (const QQuickItem *c : it->childItems())
		namedRects(c, names, clip, out);
}
} // namespace

QRectF QmlApi::itemRect(QQuickItem *root, const QStringList &names) const
{
	if (!root)
		return {};
	QRectF out;
	const QRectF all = root->mapRectToScene(root->boundingRect());
	namedRects(root, names, all, out);
	return out.toAlignedRect();
}

int QmlApi::guideHintMs() const { return qEnvironmentVariableIntValue("UJWALAM_GUIDE_HINT_MS"); }

QVariantList QmlApi::fxTypes() const
{
	QVariantList out;
	for (const FxType &t : ::fxTypes()) {
		QVariantList params;
		for (const FxParam &p : t.params)
			params.append(QVariantMap{{QStringLiteral("key"), QLatin1String(p.key)}, {QStringLiteral("label"), QLatin1String(p.label)},
						  {QStringLiteral("colour"), p.colour}, {QStringLiteral("lo"), p.lo}, {QStringLiteral("hi"), p.hi},
						  {QStringLiteral("def"), p.def}, {QStringLiteral("step"), p.step > 0 ? p.step : 1.0}, {QStringLiteral("dec"), p.dec},
						  {QStringLiteral("cdef"), QLatin1String(p.cdef)}});
		out.append(QVariantMap{{QStringLiteral("type"), QLatin1String(t.type)}, {QStringLiteral("label"), QLatin1String(t.label)},
				       {QStringLiteral("group"), QLatin1String(t.group)}, {QStringLiteral("params"), params}});
	}
	return out;
}

// ---- Theme ----

QmlTheme::QmlTheme(QObject *parent) : QObject(parent)
{
	// D471: a theme load rebuilds the token maps and tells every binding; an effects switch (full, reduced, High
	// performance) only tells the fx and motion bindings, and only when their value really changes.
	connect(theme::notifier(), &theme::Notifier::changed, this, [this]() {
		rebuild();
		emit changed();
		emit fxChanged();
		emit lookChanged();
		emit motionChanged();
	});
	connect(theme::notifier(), &theme::Notifier::effectsChanged, this, &QmlTheme::effectsSwitched);
	connect(theme::notifier(), &theme::Notifier::rejected, this, &QmlTheme::rejected);
	rebuild();
}

namespace {
struct Reads {
	qint64 c = 0, sp = 0, ty = 0, family = 0, fxEmits = 0, rebuilds = 0, checks = 0;
	QStringList stale; // "<theme> <map>": a cached map that differed from a fresh build at an effects switch
};
Reads &reads()
{
	static Reads r;
	return r;
}
} // namespace

QJsonObject qmlThemeReads()
{
	const Reads &r = reads();
	return {{QStringLiteral("c"), double(r.c)},		{QStringLiteral("sp"), double(r.sp)},
		{QStringLiteral("ty"), double(r.ty)},		{QStringLiteral("family"), double(r.family)},
		{QStringLiteral("fxEmits"), double(r.fxEmits)}, {QStringLiteral("rebuilds"), double(r.rebuilds)},
		{QStringLiteral("checks"), double(r.checks)},	{QStringLiteral("stale"), QJsonArray::fromStringList(r.stale)}};
}

void QmlTheme::effectsSwitched()
{
	if (qEnvironmentVariableIntValue("UJWALAM_HEADLESS") == 1)
		checkCache(); // tests: the cached maps must still match the pack (no stale colour or size after a switch)
	const QString f = fx();
	const bool m = motion();
	if (f != lastFx_) {
		lastFx_ = f;
		reads().fxEmits++;
		emit fxChanged();
	}
	if (m != lastMotion_ || theme::performance() != lastPerf_) {
		lastMotion_ = m;
		lastPerf_ = theme::performance();
		emit motionChanged();
	}
}

QString QmlTheme::id() const { return theme::currentId(); }

// The pack in use, not theme::available(): that loads and parses every pack file per call, and every text binding reads
// family on each theme or effects change (hundreds of reads; seconds of a blocked GUI thread, 2026-11-17).
bool QmlTheme::dark() const { return theme::currentDark(); }

QVariantMap QmlTheme::colors() const
{
	reads().c++;
	return colors_;
}

namespace {
QVariantMap buildColors()
{
	QVariantMap m;
	for (const char *t : {"bg", "panel", "field", "border", "text", "muted", "accent", "accentHi", "danger", "ok", "onAccent", "disabled"})
		m.insert(QLatin1String(t), theme::color(QLatin1String(t)));
	m.insert(QStringLiteral("warn"), theme::optionalColor(QStringLiteral("warn"), QStringLiteral("danger"))); // toasts, the warning plate
	m.insert(QStringLiteral("info"), theme::optionalColor(QStringLiteral("info"), QStringLiteral("accent")));
	return m;
}
} // namespace

QString QmlTheme::family() const
{
	reads().family++;
	return theme::currentFamily();
}

int QmlTheme::radiusSmall() const { return theme::radius(theme::Radius::Small); }
int QmlTheme::radiusMedium() const { return theme::radius(theme::Radius::Medium); }
int QmlTheme::radiusLarge() const { return theme::radius(theme::Radius::Large); }
int QmlTheme::fast() const { return theme::duration(QStringLiteral("fast")); }
int QmlTheme::normal() const { return theme::duration(QStringLiteral("normal")); }
// Animations run unless High performance is on, or the user's choice (Settings > Appearance > Animations), the Windows
// setting or UJWALAM_REDUCE_MOTION says no (motion::systemAnimations, the widget studio's rule).
bool QmlTheme::motion() const { return !theme::performance() && motion::systemAnimations(); }

QString QmlTheme::fx() const { return theme::fxLevel(theme::effects(), onAir_); }

QVariantMap QmlTheme::spring() const { return spring_; }

namespace {
QVariantMap buildSpring()
{
	const theme::Spring sp = theme::spring();
	return {{QStringLiteral("stiffness"), sp.stiffness}, {QStringLiteral("damping"), sp.damping}, {QStringLiteral("mass"), sp.mass}};
}


// ---- design system (D389): defaults, then the pack's "system" block over them ----
QVariantMap sysGroup(const QString &name, const QVariantMap &defaults)
{
	QVariantMap out = defaults;
	const QJsonObject g = theme::systemBlock().value(name).toObject();
	for (auto it = defaults.begin(); it != defaults.end(); ++it) {
		const QJsonValue v = g.value(it.key());
		if (it.value().typeId() == QMetaType::QString) {
			if (v.isString() && !v.toString().isEmpty())
				out[it.key()] = v.toString();
		} else if (v.isDouble()) {
			out[it.key()] = v.toDouble();
		}
	}
	return out;
}

QVariantMap buildElev()
{
	// e0 flat, e1 a resting card, e2 a raised control or popover, e3 a menu or toast, e4 a dialog. keyBlur and ambBlur are how far
	// the soft edge spreads past the item; the alphas are the darkest point of each shadow (a dark pack sets them stronger).
	const QJsonObject e = theme::systemBlock().value(QStringLiteral("elevation")).toObject();
	static const double defs[5][5] = {{0, 0, 0, 0, 0}, {6, 1, 0.10, 14, 0.05}, {12, 3, 0.14, 24, 0.07}, {20, 8, 0.18, 36, 0.09}, {30, 14, 0.22, 52, 0.11}};
	static const char *keys[5] = {"keyBlur", "keyY", "keyAlpha", "ambBlur", "ambAlpha"};
	QVariantMap out;
	for (int l = 0; l < 5; ++l) {
		const QJsonObject o = e.value(QStringLiteral("e%1").arg(l)).toObject();
		QVariantMap m;
		for (int k = 0; k < 5; ++k)
			m.insert(QLatin1String(keys[k]), o.contains(QLatin1String(keys[k])) ? o.value(QLatin1String(keys[k])).toDouble() : defs[l][k]);
		out.insert(QStringLiteral("e%1").arg(l), m);
	}
	return out;
}

QVariantMap buildMo()
{
	QVariantMap m = sysGroup(QStringLiteral("motion"), {{"enter", 240}, {"exit", 160}});
	m.insert(QStringLiteral("fast"), theme::duration(QStringLiteral("fast")));
	m.insert(QStringLiteral("normal"), theme::duration(QStringLiteral("normal")));
	m.insert(QStringLiteral("slow"), theme::duration(QStringLiteral("slow")));
	m.insert(QStringLiteral("enter"), std::min(599.0, m.value(QStringLiteral("enter")).toDouble())); // the project rule: entrances under 600 ms
	m.insert(QStringLiteral("exit"), std::min(399.0, m.value(QStringLiteral("exit")).toDouble()));   // exits under 400 ms
	return m;
}

QString texUrl(const QString &name)
{
	const QString p = QStringLiteral(":/theme-tex/%1/%2.png").arg(theme::currentId(), name);
	return QFile::exists(p) ? QStringLiteral("qrc") + p : QString(); // a custom pack without embedded pictures keeps flat fills
}

QVariantMap buildTex()
{
	QVariantMap out;
	const QJsonObject sl = theme::textureBlock().value(QStringLiteral("slices")).toObject();
	for (auto it = sl.begin(); it != sl.end(); ++it) {
		const QString src = texUrl(it.key());
		if (src.isEmpty())
			continue;
		const QJsonObject s = it.value().toObject();
		out.insert(it.key(), QVariantMap{{QStringLiteral("src"), src}, {QStringLiteral("m"), s.value(QStringLiteral("margin")).toInt()},
						 {QStringLiteral("o"), s.value(QStringLiteral("outset")).toInt()},
						 {QStringLiteral("tile"), s.value(QStringLiteral("tile")).toString(QStringLiteral("round"))}});
	}
	return out;
}

QVariantMap buildArt()
{
	// Still pictures in every fx (the user, 2026-11-27: on air the smoke and drips stand still); nothing here moves.
	QVariantMap out;
	for (const QJsonValue &a : theme::textureBlock().value(QStringLiteral("art")).toArray())
		if (const QString src = texUrl(a.toString()); !src.isEmpty())
			out.insert(a.toString(), src);
	return out;
}

QVariantMap buildAmbientSrc()
{
	QVariantMap out;
	const QJsonObject a = theme::ambientBlock();
	for (const char *k : {"smoke", "drip"})
		if (a.value(QLatin1String(k)).toBool())
			if (const QString src = texUrl(QLatin1String(k)); !src.isEmpty())
				out.insert(QLatin1String(k), src);
	return out;
}

QColor gradColor(const QJsonValue &v, const QColor &fallback)
{
	const QString s = v.toString();
	if (s.startsWith(QLatin1Char('#'))) {
		const QColor c(s);
		if (c.isValid())
			return c;
	}
	return fallback;
}

QColor resolveDepthColor(const QString &ref, const QColor &fallback)
{
	if (ref.isEmpty())
		return fallback;
	if (ref.startsWith(QLatin1Char('#'))) {
		const QColor c(ref);
		if (c.isValid())
			return c;
	}
	if (ref == QLatin1String("auto"))
		return theme::color(QStringLiteral("accent"));
	const QColor tok = theme::color(ref);
	return tok.isValid() ? tok : fallback;
}

QVariantMap buildGrad()
{
	const QJsonObject g = theme::gradientsBlock();
	const auto loadPair = [&](const char *key, const QColor &fallback, QColor &topOut, QColor &botOut, bool &hasOut) {
		const QJsonObject o = g.value(QLatin1String(key)).toObject();
		topOut = gradColor(o.value(QStringLiteral("from")), fallback);
		botOut = gradColor(o.value(QStringLiteral("to")), fallback);
		hasOut = !o.isEmpty() && topOut.isValid() && botOut.isValid() && topOut != botOut;
		if (!hasOut) {
			topOut = fallback;
			botOut = fallback;
		}
	};
	QColor winTop, winBot, panelTop, panelBot, accentTop, accentBot, ctrlTop, ctrlBot;
	bool hasWindow = false, hasPanel = false, hasAccent = false, hasControl = false;
	loadPair("window", theme::color(QStringLiteral("bg")), winTop, winBot, hasWindow);
	loadPair("panel", theme::color(QStringLiteral("panel")), panelTop, panelBot, hasPanel);
	loadPair("accent", theme::color(QStringLiteral("accent")), accentTop, accentBot, hasAccent);
	loadPair("control", theme::color(QStringLiteral("field")), ctrlTop, ctrlBot, hasControl);
	return {{QStringLiteral("winTop"), winTop},       {QStringLiteral("winBot"), winBot},
		{QStringLiteral("panelTop"), panelTop},   {QStringLiteral("panelBot"), panelBot},
		{QStringLiteral("accentTop"), accentTop}, {QStringLiteral("accentBot"), accentBot},
		{QStringLiteral("ctrlTop"), ctrlTop},     {QStringLiteral("ctrlBot"), ctrlBot},
		{QStringLiteral("hasWindow"), hasWindow}, {QStringLiteral("hasPanel"), hasPanel},
		{QStringLiteral("hasAccent"), hasAccent}, {QStringLiteral("hasControl"), hasControl}};
}

QVariantMap buildGradPlain()
{
	const QColor bg = theme::color(QStringLiteral("bg"));
	const QColor panel = theme::color(QStringLiteral("panel"));
	const QColor accent = theme::color(QStringLiteral("accent"));
	const QColor field = theme::color(QStringLiteral("field"));
	return {{QStringLiteral("winTop"), bg},        {QStringLiteral("winBot"), bg},
		{QStringLiteral("panelTop"), panel},   {QStringLiteral("panelBot"), panel},
		{QStringLiteral("accentTop"), accent}, {QStringLiteral("accentBot"), accent},
		{QStringLiteral("ctrlTop"), field},    {QStringLiteral("ctrlBot"), field},
		{QStringLiteral("hasWindow"), false},  {QStringLiteral("hasPanel"), false},
		{QStringLiteral("hasAccent"), false},  {QStringLiteral("hasControl"), false}};
}

QVariantMap buildRim()
{
	const bool dark = theme::currentDark();
	const QColor white(Qt::white);
	const QColor black(Qt::black);
	const QColor accent = theme::color(QStringLiteral("accent"));
	const QColor accentHi = theme::color(QStringLiteral("accentHi"));
	const QJsonObject depth = theme::depthBlock();
	const QJsonObject card = depth.value(QStringLiteral("card")).toObject();
	const QJsonObject pbtn = depth.value(QStringLiteral("primaryButton")).toObject();
	const QJsonObject cardRim = card.value(QStringLiteral("rim")).toObject();
	const QJsonObject cardHi = card.value(QStringLiteral("highlight")).toObject();
	const QJsonObject cardGlow = card.value(QStringLiteral("glow")).toObject();
	const QJsonObject taskGlow = depth.value(QStringLiteral("taskPanel")).toObject().value(QStringLiteral("glow")).toObject();
	const QJsonObject toastGlow = depth.value(QStringLiteral("toast")).toObject().value(QStringLiteral("glow")).toObject();
	const QJsonObject innerGlow = cardRim.value(QStringLiteral("innerGlow")).toObject();

	QColor top = white;
	double topAlpha = dark ? 0.07 : 0.60;
	if (!cardRim.isEmpty()) {
		top = resolveDepthColor(cardRim.value(QStringLiteral("from")).toString(), white);
		topAlpha = dark ? 0.28 : 0.65;
	} else if (!cardHi.isEmpty()) {
		top = resolveDepthColor(cardHi.value(QStringLiteral("color")).toString(), white);
		const double hiOp = cardHi.value(QStringLiteral("opacity")).toDouble(dark ? 0.10 : 0.75);
		topAlpha = dark ? std::clamp(hiOp, 0.04, 0.22) : std::clamp(hiOp * 0.85, 0.25, 0.80);
	} else if (cardGlow.value(QStringLiteral("when")).toString() == QLatin1String("always")) {
		top = resolveDepthColor(cardGlow.value(QStringLiteral("color")).toString(), accentHi);
		topAlpha = dark ? 0.22 : 0.45;
	}

	const bool hasExtrusion = card.contains(QStringLiteral("extrusion")) || pbtn.contains(QStringLiteral("extrusion"));
	const QColor bot = black;
	double botAlpha = dark ? (hasExtrusion ? 0.30 : 0.20) : (!cardHi.isEmpty() ? 0.08 : 0.04);
	if (!card.contains(QStringLiteral("shadow")) && !hasExtrusion && cardRim.isEmpty() && cardHi.isEmpty())
		botAlpha = 0.0;

	QColor glow = accentHi.isValid() ? accentHi : accent;
	double glowAlpha = 0.0;
	if (cardGlow.value(QStringLiteral("when")).toString() == QLatin1String("always")) {
		glow = resolveDepthColor(cardGlow.value(QStringLiteral("color")).toString(), glow);
		glowAlpha = std::clamp(cardGlow.value(QStringLiteral("opacity")).toDouble(0.14) * 1.4, 0.12, 0.34);
	} else if (!innerGlow.isEmpty()) {
		glow = resolveDepthColor(innerGlow.value(QStringLiteral("color")).toString(), glow);
		glowAlpha = std::clamp(innerGlow.value(QStringLiteral("opacity")).toDouble(0.25) * 0.65, 0.10, 0.30);
	} else if (taskGlow.value(QStringLiteral("when")).toString() == QLatin1String("always")) {
		glow = resolveDepthColor(taskGlow.value(QStringLiteral("color")).toString(), glow);
		glowAlpha = std::clamp(taskGlow.value(QStringLiteral("opacity")).toDouble(0.16) * 0.70, 0.08, 0.20);
	} else if (toastGlow.value(QStringLiteral("when")).toString() == QLatin1String("always")) {
		glow = resolveDepthColor(toastGlow.value(QStringLiteral("color")).toString(), glow);
		glowAlpha = std::clamp(toastGlow.value(QStringLiteral("opacity")).toDouble(0.18) * 0.65, 0.08, 0.20);
	}

	return {{QStringLiteral("top"), top},   {QStringLiteral("topAlpha"), topAlpha},
		{QStringLiteral("bot"), bot},   {QStringLiteral("botAlpha"), botAlpha},
		{QStringLiteral("glow"), glow}, {QStringLiteral("glowAlpha"), glowAlpha}};
}

QVariantMap buildRimPlain()
{
	const QColor accentHi = theme::color(QStringLiteral("accentHi"));
	return {{QStringLiteral("top"), QColor(Qt::white)},
		{QStringLiteral("topAlpha"), 0.0},
		{QStringLiteral("bot"), QColor(Qt::black)},
		{QStringLiteral("botAlpha"), 0.0},
		{QStringLiteral("glow"), accentHi.isValid() ? accentHi : QColor(Qt::white)},
		{QStringLiteral("glowAlpha"), 0.0}};
}
} // namespace

// D471 (HP3): every map is built here, once per theme load (file reads, JSON walks and resource lookups included);
// the getters below hand out the shared copy, so a binding pass no longer rebuilds them hundreds of times.
void QmlTheme::rebuild()
{
	reads().rebuilds++;
	colors_ = buildColors();
	spring_ = buildSpring();
	sp_ = sysGroup(QStringLiteral("space"), {{"xs", 4}, {"s", 8}, {"m", 12}, {"l", 16}, {"xl", 24}, {"xxl", 32}});
	ty_ = sysGroup(QStringLiteral("type"), {{"caption", 12}, {"small", 13}, {"body", 14}, {"subtitle", 16}, {"title", 20}, {"display", 28},
						 {"displayFamily", QStringLiteral("Barlow")}});
	elev_ = buildElev();
	ring_ = sysGroup(QStringLiteral("ring"), {{"width", 2}, {"offset", 2}, {"alpha", 0.55}});
	st_ = sysGroup(QStringLiteral("state"), {{"hover", 0.07}, {"pressed", 0.13}, {"disabled", 0.55}});
	mo_ = buildMo();
	tex_ = buildTex();
	art_ = buildArt();
	ambientSrc_ = buildAmbientSrc();
	grad_ = buildGrad();
	gradPlain_ = buildGradPlain();
	rim_ = buildRim();
	rimPlain_ = buildRimPlain();
	lastFx_ = fx();
	lastMotion_ = motion();
	lastPerf_ = theme::performance();
}

void QmlTheme::checkCache()
{
	Reads &r = reads();
	r.checks++;
	const QVariantMap now[] = {buildColors(), buildSpring(), buildElev(), buildMo(), buildTex(), buildArt(), buildGrad(), buildRim()};
	const QVariantMap *had[] = {&colors_, &spring_, &elev_, &mo_, &tex_, &art_, &grad_, &rim_};
	static const char *names[] = {"c", "spring", "elev", "mo", "tex", "art", "grad", "rim"};
	for (int i = 0; i < 8; ++i)
		if (now[i] != *had[i])
			r.stale.append(theme::currentId() + QLatin1Char(' ') + QLatin1String(names[i]));
}

bool QmlTheme::performance() const { return theme::performance(); }

QVariantMap QmlTheme::perf() const
{
	static const QVariantMap v = [] {
		QVariantMap m{{QStringLiteral("cosmeticEvery"), 3}};
		QFile f(QStringLiteral(":/studio/performance-mode.json"));
		if (f.open(QIODevice::ReadOnly)) {
			const QJsonObject o = QJsonDocument::fromJson(f.readAll()).object();
			if (o.value(QStringLiteral("cosmeticEvery")).isDouble())
				m[QStringLiteral("cosmeticEvery")] = std::clamp(o.value(QStringLiteral("cosmeticEvery")).toInt(), 1, 10);
		}
		return m;
	}();
	return v;
}

QVariantMap QmlTheme::sp() const
{
	reads().sp++;
	return sp_;
}

QVariantMap QmlTheme::ty() const
{
	reads().ty++;
	return ty_;
}

QVariantMap QmlTheme::elev() const { return elev_; }
QVariantMap QmlTheme::ring() const { return ring_; }
QVariantMap QmlTheme::st() const { return st_; }
QVariantMap QmlTheme::mo() const { return mo_; }
QVariantMap QmlTheme::grad() const { return fx() == QStringLiteral("plain") ? gradPlain_ : grad_; }
QVariantMap QmlTheme::rim() const { return fx() == QStringLiteral("plain") ? rimPlain_ : rim_; }
QVariantMap QmlTheme::tex() const { return fx() == QStringLiteral("plain") ? QVariantMap() : tex_; } // plain: flat fills
QVariantMap QmlTheme::art() const { return art_; }

QVariantMap QmlTheme::ambient() const
{
	if (fx() != QStringLiteral("full") || onAir_ || !motion())
		return {};
	return ambientSrc_;
}

// D471: going live or stopping tells the fx bindings only when the fx level really changes (High performance is
// already plain, so a stream start there re-runs nothing). The log line names each change (HP1).
void QmlTheme::setOnAir(bool on)
{
	if (on == onAir_)
		return;
	onAir_ = on;
	const QString f = fx();
	qInfo("theme: on air %s (fx %s)", on ? "on" : "off", qPrintable(f));
	if (f == lastFx_)
		return;
	lastFx_ = f;
	reads().fxEmits++;
	emit fxChanged();
}

void QmlTheme::setRareui(bool on)
{
	if (on == rareui_)
		return;
	rareui_ = on;
	emit lookChanged();
}

// Empty (the plain look) unless rareui-look is on and the pack names a style with the components flag on.
QString QmlTheme::buttonStyle() const { return rareui_ ? theme::component(QStringLiteral("button.style")) : QString(); }

QString QmlTheme::tabsStyle() const { return rareui_ ? theme::component(QStringLiteral("tabs")) : QString(); }

QString QmlTheme::spinnerStyle() const
{
	const QString s = rareui_ ? theme::component(QStringLiteral("spinner")) : QString();
	return s.isEmpty() ? QStringLiteral("ring") : s;
}

void QmlTheme::setComponentsOn(bool on)
{
	theme::setComponents(on);
	emit lookChanged();
}

QString QmlTheme::icon(const QString &name, const QString &token, int px) const
{
	const QColor c = token.startsWith(QLatin1Char('#')) ? QColor(token) : theme::color(token);
	return QStringLiteral("image://icon/%1/%2/%3").arg(name, c.name().mid(1)).arg(std::clamp(px, 8, 64));
}

bool QmlTheme::setCurrent(const QString &id) { return theme::setCurrent(id); }
void QmlTheme::setEffects(const QString &mode) { theme::setEffects(mode); }

QVariantList QmlTheme::themes() const
{
	QVariantList out;
	for (const theme::Info &i : theme::available())
		out.append(QVariantMap{{QStringLiteral("id"), i.id}, {QStringLiteral("name"), i.name}, {QStringLiteral("topic"), i.topic},
				       {QStringLiteral("dark"), i.dark}, {QStringLiteral("accent"), i.accent.name()}, {QStringLiteral("bg"), i.bg.name()},
				       {QStringLiteral("panel"), i.panel.name()}, {QStringLiteral("text"), i.text.name()}});
	return out;
}

QString QmlTheme::effects() const { return theme::effects(); }

void QmlTheme::setMotionMode(const QString &mode)
{
	motion::setMode(mode);
	effectsSwitched(); // D471: only the motion (and, through ambient, fx) bindings
	emit fxChanged(); // ambient reads motion
}

QString QmlTheme::motionMode() const { return motion::mode(); }

// ---- Icons ----

IconProvider::IconProvider() : QQuickImageProvider(QQuickImageProvider::Pixmap) {}

QPixmap IconProvider::requestPixmap(const QString &id, QSize *size, const QSize &)
{
	const QStringList p = id.split(QLatin1Char('/'));
	const QString name = p.value(0);
	const QColor c(QLatin1Char('#') + p.value(1));
	const int px = std::clamp(p.value(2).toInt(), 8, 64);
	QPixmap pm = icons::picture(name, c.isValid() ? c : QColor(Qt::white), px);
	if (size)
		*size = QSize(px, px);
	return pm;
}

// ---- Previews ----

namespace {
ApiClient *g_api = nullptr;
}

PreviewSurface::PreviewSurface(QWindow *parent) : QRasterWindow(parent) {}

void PreviewSurface::paintEvent(QPaintEvent *)
{
	QPainter p(this);
	p.fillRect(QRect(QPoint(0, 0), size()), QColor(10, 9, 14)); // the preview surface stays dark in every theme
}

bool PreviewSurface::nativeEvent(const QByteArray &eventType, void *message, qintptr *result)
{
#ifdef Q_OS_WIN
	if (eventType == "windows_generic_MSG") {
		const MSG *msg = static_cast<const MSG *>(message);
		const bool click_notify = msg->message == WM_PARENTNOTIFY &&
					  (LOWORD(msg->wParam) == WM_LBUTTONDOWN || LOWORD(msg->wParam) == WM_RBUTTONDOWN);
		if (click_notify || msg->message == WM_SETFOCUS || msg->message == WM_LBUTTONDOWN) {
			// A click or focus inside the embedded child preview must clear any focused QML text input (so
			// win.typing drops) and return keyboard focus to the parent studio window so Ctrl+Z never gets lost.
			if (auto *qw = qobject_cast<QQuickWindow *>(parent())) {
				if (QQuickItem *fi = qw->activeFocusItem())
					fi->setFocus(false);
				if (qw->isVisible()) {
					if (HWND hwnd = reinterpret_cast<HWND>(qw->winId())) {
						if (GetFocus() == reinterpret_cast<HWND>(winId()))
							SetFocus(hwnd);
					}
					qw->requestActivate();
				}
			}
			if (msg->message == WM_SETFOCUS) {
				if (result)
					*result = 0;
				return true;
			}
		}
	}
#endif
	return QRasterWindow::nativeEvent(eventType, message, result);
}

void PreviewView::setApi(ApiClient *api) { g_api = api; }

PreviewView::PreviewView(QQuickItem *parent) : QQuickItem(parent)
{
	setFlag(ItemHasContents, false);
	debounce_.setSingleShot(true);
	debounce_.setInterval(150);
	connect(&debounce_, &QTimer::timeout, this, &PreviewView::embed);
	// A move of an ancestor (a panel resized, the window laid out again) moves this item without a geometryChange of
	// its own: check the placement a few times a second.
	track_.setInterval(250);
	connect(&track_, &QTimer::timeout, this, &PreviewView::place);
	setMessage(QStringLiteral("Preview loading..."));
}

PreviewView::~PreviewView()
{
	delete surface_; // the host drops a preview whose parent window is gone
}

void PreviewView::setCanvas(const QString &c)
{
	if (c == canvas_)
		return;
	canvas_ = c;
	emit canvasChanged();
	schedule();
}

void PreviewView::setMessage(const QString &m)
{
	if (m == message_)
		return;
	message_ = m;
	emit messageChanged();
}

void PreviewView::geometryChange(const QRectF &now, const QRectF &before)
{
	QQuickItem::geometryChange(now, before);
	place();
}

void PreviewView::itemChange(ItemChange change, const ItemChangeData &value)
{
	QQuickItem::itemChange(change, value);
	if (change == ItemSceneChange) {
		delete surface_;
		embedded_ = false;
		if (value.window) {
			surface_ = new PreviewSurface(value.window);
			track_.start();
		} else {
			track_.stop();
		}
		placed_ = QRect();
		place();
	} else if (change == ItemVisibleHasChanged) {
		if (isVisible() && surface_)
			track_.start();
		else
			track_.stop();
		place();
		// Back on Streaming (W1 review): an embedding that was skipped or failed while hidden (a resize, a start on another
		// workspace, a host restart) is done now, not only after the next resize.
		if (isVisible() && (!embedded_ || pending_))
			schedule();
	} else if (change == ItemDevicePixelRatioHasChanged) {
		// Moved to a display with another scale (Codex review of Q2): the same logical rectangle is a new pixel size,
		// so embed() sends preview.open again (it compares the pixel size it last sent).
		schedule();
	}
}

void PreviewView::place()
{
	if (!surface_)
		return;
	const QRect r = mapRectToScene(boundingRect()).toAlignedRect();
	// Shown while a preview.open is on its way too: the host checks the parent window during that call.
	const bool show = isVisible() && r.width() > 0 && r.height() > 0 && (embedded_ || busy_);
	if (r != placed_) {
		placed_ = r;
		surface_->setGeometry(r);
		schedule();
	}
	if (surface_->isVisible() != show)
		showSurface(show);
}

// Every show or hide of the native window goes through here, so the probe can count one that happened while this item was
// hidden (W1 review: a preview flashing over the Creation or Socials page).
void PreviewView::showSurface(bool on)
{
	if (!surface_)
		return;
	if (on && !isVisible())
		shownHidden_++;
	surface_->setVisible(on);
}

QVariantMap PreviewView::probe() const
{
	return {{QStringLiteral("canvas"), canvas_}, {QStringLiteral("visible"), isVisible()}, {QStringLiteral("embedded"), embedded_},
		{QStringLiteral("pending"), pending_}, {QStringLiteral("surfaceShown"), surface_ ? surface_->isVisible() : false},
		{QStringLiteral("opens"), opens_}, {QStringLiteral("opensHidden"), opensHidden_}, {QStringLiteral("shownHidden"), shownHidden_},
		{QStringLiteral("message"), message_}};
}

void PreviewView::schedule() { debounce_.start(); }

void PreviewView::reembed()
{
	embedded_ = false;
	sent_ = QSize();
	schedule();
}

void PreviewView::embed()
{
	if (!g_api || !surface_ || canvas_.isEmpty() || !window())
		return;
	if (busy_) {
		again_ = true;
		return;
	}
	if (!isVisible()) {
		// Hidden (another workspace, W1): no preview.open and no native window over the page; it waits until shown again.
		again_ = false;
		pending_ = true;
		return;
	}
	pending_ = false;
	const qreal dpr = window()->devicePixelRatio();
	const int w = (int)std::lround(width() * dpr), h = (int)std::lround(height() * dpr);
	if (w < 120 || h < 90) {
		showSurface(false);
		return setMessage(QStringLiteral("Make this area larger to show the preview."));
	}
	if (embedded_ && sent_ == QSize(w, h))
		return; // placed again, same size: the host's window moved with its parent
	surface_->setGeometry(placed_);
	showSurface(true); // the host refuses a parent that is not a real window yet
	QJsonObject p;
	p.insert(QStringLiteral("canvas"), canvas_);
	p.insert(QStringLiteral("parent"), QString::number((qulonglong)surface_->winId()));
	p.insert(QStringLiteral("x"), 0);
	p.insert(QStringLiteral("y"), 0);
	p.insert(QStringLiteral("width"), w);
	p.insert(QStringLiteral("height"), h);
	busy_ = true;
	opens_++;
	if (!isVisible())
		opensHidden_++;
	QPointer<PreviewView> self(this);
	g_api->host(QStringLiteral("preview.open"), p, [self, w, h](bool ok, const QJsonObject &b, const QString &err) {
		if (!self)
			return;
		self->busy_ = false;
		if (!ok) {
			const bool was = self->embedded_;
			self->embedded_ = false;
			if (was)
				emit self->embeddedChanged();
			if (self->surface_)
				self->showSurface(false);
			const QString detail = b.value(QStringLiteral("detail")).toString();
			self->setMessage(QStringLiteral("No preview here: ") + (detail.isEmpty() ? err : detail));
			// The host may still be starting or loading the project (no canvas yet): try again (D280).
			if (!self->again_ && self->isVisible())
				QTimer::singleShot(2000, self, [self]() { if (self) self->schedule(); });
		} else {
			self->sent_ = QSize(w, h);
			self->setMessage(QString());
			if (!self->embedded_) { // the launcher's studio swap waits for this line (LU4, D346)
				self->embedded_ = true;
				emit self->embeddedChanged();
				std::printf("studio attach: preview %s embedded\n", qUtf8Printable(self->canvas_));
				std::fflush(stdout);
			}
			self->place();
		}
		if (self->again_) {
			self->again_ = false;
			self->embed();
		}
	});
}
