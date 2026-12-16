// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: native preview windows. See preview.h.
//
// Threading: windows are created and pumped on one UI thread. obs_display draws on the libobs graphics thread
// through draw_cb; it looks the canvas up by name on every frame (a strong ref held only for that frame), so a
// canvas that is reset or removed by a project load never dangles here.
#include "preview.h"
#include "log.h"
#include "rpc_server.h"

#include <obs.h>
#include <graphics/vec4.h>

#ifdef _WIN32
#include <windows.h>
#include <windowsx.h>
#else
#include "compat_win32.h"
#include "obs_runtime.h"
#include <deque>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <X11/cursorfont.h>
#endif

#include <algorithm>
#include <atomic>
#include <cmath>
#include <future>
#include <vector>

#ifdef _WIN32
static const wchar_t *kClass = L"UjwalamPreview";
static const UINT WM_APP_RUN = WM_APP + 1;
static const UINT_PTR kRefreshTimer = 1; // re-reads the selected layer's placement (inspector edits, scene switches)
static const UINT_PTR kDragTimer = 2;    // while dragging: applies a rectangle that waits for the apply interval (D335)
#endif

struct Previews::Win {
	std::string canvas;
	mutable std::atomic<double> dpi{1.0}; // window DPI / 96, set on the UI thread (view_of), read by draw_cb
#ifdef _WIN32
	HWND hwnd = nullptr;
#else
	unsigned long xwin = 0; // X11 window id
#endif
	obs_display_t *display = nullptr;
	Previews *owner = nullptr;
	std::string screen; // where it opened: "main display" or "embedded", plus the GDI device name
#ifdef _WIN32
	HWND parent = nullptr; // embedded: the studio shell window it is a child of
#else
	unsigned long parent = 0; // embedded: the studio's X window it is a child of
#endif
	// Headless embedded (LU4 tests, Codex review of D346): the child window never gets WS_VISIBLE, so it stays unseen
	// whatever later happens to the parent (a child is visible only with its own WS_VISIBLE). Show requests are
	// stripped in WM_WINDOWPOSCHANGING and WM_STYLECHANGING; one that gets past both is undone by the refresh timer.
	bool never_show = false;
	// Selection boxes drawn (graphics thread); preview.list shows it so a test knows the box was really drawn.
	std::atomic<uint64_t> selection_draws{0};
	// Idle load (2026-11-18): false while the window cannot be seen (hidden, its top-level window minimised, zero
	// size); the display is then disabled (obs_display_set_enabled) and libobs skips its render pass. UI thread writes.
	std::atomic<bool> drawing{true};
};

namespace {

void canvas_base(const std::string &canvas, uint32_t &w, uint32_t &h, obs_canvas_t **out)
{
	*out = nullptr;
	struct obs_video_info ovi = {};
	if (canvas == "H") {
		obs_get_video_info(&ovi);
	} else {
		obs_canvas_t *c = obs_get_canvas_by_name(canvas.c_str());
		if (c && obs_canvas_get_video_info(c, &ovi))
			*out = c;
		else if (c)
			obs_canvas_release(c);
	}
	w = ovi.base_width;
	h = ovi.base_height;
}

// libobs's immediate vertex buffer holds IMMEDIATE_COUNT (512) vertices; gs_vertex2f past it would grow the array that
// buffer owns. Each solid_pass resets the count; a quad that does not fit is left out (a selection box needs 60).
constexpr int kImmediateMax = 512;
thread_local int g_verts = 0;

// Immediate-mode triangles (two per quad) in canvas coordinates; the caller has the solid effect's pass open.
void quad(float ax, float ay, float bx, float by, float cx, float cy, float dx, float dy) // a b c d around
{
	if (g_verts + 6 > kImmediateMax)
		return;
	g_verts += 6;
	gs_vertex2f(ax, ay);
	gs_vertex2f(bx, by);
	gs_vertex2f(cx, cy);
	gs_vertex2f(ax, ay);
	gs_vertex2f(cx, cy);
	gs_vertex2f(dx, dy);
}

// A line of thickness t from p to q, extended by t/2 at both ends so that box corners close.
void line(double px, double py, double qx, double qy, double t)
{
	double dx = qx - px, dy = qy - py, len = std::hypot(dx, dy);
	if (len <= 0)
		return;
	double ux = dx / len * t / 2, uy = dy / len * t / 2; // along
	double nx = -uy, ny = ux;                            // across
	px -= ux;
	py -= uy;
	qx += ux;
	qy += uy;
	quad((float)(px + nx), (float)(py + ny), (float)(qx + nx), (float)(qy + ny), (float)(qx - nx), (float)(qy - ny),
	     (float)(px - nx), (float)(py - ny));
}

void solid_pass(const vec4 &col, const std::function<void()> &emit)
{
	gs_effect_t *solid = obs_get_base_effect(OBS_EFFECT_SOLID);
	gs_eparam_t *color = gs_effect_get_param_by_name(solid, "color");
	gs_effect_set_vec4(color, &col);
	gs_technique_t *tech = gs_effect_get_technique(solid, "Solid");
	gs_technique_begin(tech);
	gs_technique_begin_pass(tech, 0);
	// Immediate mode (false): libobs's own persistent vertex buffer. gs_render_start(true) + gs_render_stop makes a
	// buffer, draws it and destroys it while the d3d11 device still has it loaded as the current vertex buffer; the next
	// draw that does not load its own buffer then reads freed memory ("This vertex shader requires a point buffer", then
	// an access violation in d3d11: host crash 2026-11-11, a shadow switched on while a selection box was drawn).
	g_verts = 0;
	gs_render_start(false);
	emit();
	gs_render_stop(GS_TRIS);
	gs_load_vertexbuffer(nullptr); // leave no buffer of ours loaded for the draws that follow in this frame
	gs_technique_end_pass(tech);
	gs_technique_end(tech);
}

// Selection box, corner handles and the rotate handle (24 screen px above the top edge, preview_edit.cpp), in canvas coordinates (the caller's ortho), sized in screen px (k = canvas px
// per screen px) so they look the same at any preview size. A dark rim under a light line reads on any picture.
// Elements (is_element = true) only show the outer border and corner scale handles (no rotation or edge handles).
void draw_selection(const pedit::Rect &r, double k, bool is_element = false)
{
	double c[4][2];
	pedit::corners(r, c);
	double tx = (c[0][0] + c[1][0]) / 2, ty = (c[0][1] + c[1][1]) / 2, hx = tx, hy = ty;
	if (!is_element)
		pedit::rotate_handle(r, 24 * k, hx, hy);
	auto box = [&](double t, double hs) {
		for (int i = 0; i < 4; i++)
			line(c[i][0], c[i][1], c[(i + 1) % 4][0], c[(i + 1) % 4][1], t);
		if (!is_element) {
			line(tx, ty, hx, hy, t);
			quad((float)hx, (float)(hy - hs), (float)(hx + hs), (float)hy, (float)hx, (float)(hy + hs),
			     (float)(hx - hs), (float)hy); // a diamond: the rotate handle
		}
		for (auto &p : c)
			quad((float)(p[0] - hs), (float)(p[1] - hs), (float)(p[0] + hs), (float)(p[1] - hs), (float)(p[0] + hs),
			     (float)(p[1] + hs), (float)(p[0] - hs), (float)(p[1] + hs));
		if (!is_element) {
			const double es = hs * 0.75; // edge handles (D330): smaller squares at the middle of each side
			for (int i = 0; i < 4; i++) {
				const double ex = (c[i][0] + c[(i + 1) % 4][0]) / 2, ey = (c[i][1] + c[(i + 1) % 4][1]) / 2;
				quad((float)(ex - es), (float)(ey - es), (float)(ex + es), (float)(ey - es),
				     (float)(ex + es), (float)(ey + es), (float)(ex - es), (float)(ey + es));
			}
		}
	};
	vec4 rim, fg;
	vec4_set(&rim, 0.0f, 0.0f, 0.0f, 1.0f);
	vec4_set(&fg, 0.36f, 0.75f, 1.0f, 1.0f);
	solid_pass(rim, [&] { box(4 * k, 6 * k); });
	solid_pass(fg, [&] { box(2 * k, 5 * k); });
}

void draw_element_outlines(const std::vector<pedit::Item> &boxes, const std::string &selected_id, double k)
{
	// Once an element is selected, show ONLY its clean selection box + handles (no stack of unselected boxes).
	if (!selected_id.empty())
		return;
	std::vector<const pedit::Rect *> rest;
	for (const auto &it : boxes)
		if (it.r.w > 0 && it.r.h > 0)
			rest.push_back(&it.r);
	if (rest.empty())
		return;
	vec4 rim, fg;
	vec4_set(&rim, 0.0f, 0.0f, 0.0f, 0.22f);
	vec4_set(&fg, 0.36f, 0.75f, 1.0f, 0.28f);
	gs_blend_state_push();
	gs_enable_blending(true);
	gs_blend_function_separate(GS_BLEND_SRCALPHA, GS_BLEND_INVSRCALPHA, GS_BLEND_ONE, GS_BLEND_INVSRCALPHA);
	// Up to 16 boxes per pass = 384 vertices (< kImmediateMax 512).
	for (size_t off = 0; off < rest.size(); off += 16) {
		const size_t end = std::min(rest.size(), off + 16);
		auto emit = [&](double t) {
			for (size_t i = off; i < end; i++) {
				double c[4][2];
				pedit::corners(*rest[i], c);
				for (int j = 0; j < 4; j++)
					line(c[j][0], c[j][1], c[(j + 1) % 4][0], c[(j + 1) % 4][1], t);
			}
		};
		solid_pass(rim, [&] { emit(2 * k); });
		solid_pass(fg, [&] { emit(1 * k); });
	}
	gs_blend_state_pop();
}

// Snap guide lines (D272) across the whole canvas, sized in screen px like the selection box.
void draw_guides(double x, double y, double cw, double ch, double k)
{
	auto lines = [&](double t) {
		if (!std::isnan(x))
			line(x, 0, x, ch, t);
		if (!std::isnan(y))
			line(0, y, cw, y, t);
	};
	vec4 rim, fg;
	vec4_set(&rim, 0.0f, 0.0f, 0.0f, 1.0f);
	vec4_set(&fg, 1.0f, 0.3f, 0.75f, 1.0f);
	solid_pass(rim, [&] { lines(3 * k); });
	solid_pass(fg, [&] { lines(1 * k); });
}

double update_dpi(const Previews::Win *w)
{
#ifdef _WIN32
	const UINT dpi = w && w->hwnd ? GetDpiForWindow(w->hwnd) : 96;
	const double d = dpi ? dpi / 96.0 : 1.0;
#else
	const double d = 1.0; // X11 pixels are device pixels; the studio's Qt scale stays on its side
#endif
	if (w)
		w->dpi.store(d);
	return d;
}

void draw_cb(void *param, uint32_t cx, uint32_t cy)
{
	auto *w = static_cast<Previews::Win *>(param);
	uint32_t bw = 0, bh = 0;
	obs_canvas_t *c = nullptr;
	canvas_base(w->canvas, bw, bh, &c);
	if (!bw || !bh || !cx || !cy || (w->canvas != "H" && !c)) {
		if (c)
			obs_canvas_release(c);
		return;
	}
	const double dpi = w->dpi.load();
	const pedit::View v = pedit::fit_view((double)cx, (double)cy, (double)bw, (double)bh, dpi);
	const int vx = (int)v.vx, vy = (int)v.vy, vw = (int)v.vw, vh = (int)v.vh;
	if (vw > 0 && vh > 0) {
		gs_viewport_push();
		gs_projection_push();
		gs_ortho(0.0f, (float)bw, 0.0f, (float)bh, -100.0f, 100.0f);
		gs_set_viewport(vx, vy, vw, vh);
		if (w->canvas == "H")
			obs_render_main_texture();
		else
			obs_render_canvas_texture(c);
		gs_projection_pop();
		gs_viewport_pop();
	}
	pedit::Rect sel; // copied under the editor's lock; drawn with no lock held
	bool sel_is_el = false;
	const bool has_sel = w->owner && vw > 0 && w->owner->editor().selection(w->canvas, sel, &sel_is_el);
	std::vector<pedit::Item> el_boxes;
	std::string el_sel_id;
	const bool has_el = w->owner && vw > 0 && w->owner->editor().element_boxes(w->canvas, el_boxes, el_sel_id);
	double gx = NAN, gy = NAN;
	const bool has_guides = w->owner && vw > 0 && w->owner->editor().snap_lines(w->canvas, gx, gy);
	const bool draw_frame = vx > 0 || vy > 0;
	if (vw > 0 && vh > 0 && (draw_frame || has_el || has_sel || has_guides)) {
		// Draw in the full preview viewport (0, 0, cx, cy) mapped onto the canvas coordinate space so the rotate
		// handle and edge/corner handles in the dark overscan margin are never clipped.
		const double k = (double)bw / vw * dpi; // canvas px per logical px (D335: DPI-scaled handles)
		const double ox0 = -v.vx * bw / v.vw;
		const double ox1 = ((double)cx - v.vx) * bw / v.vw;
		const double oy0 = -v.vy * bh / v.vh;
		const double oy1 = ((double)cy - v.vy) * bh / v.vh;
		gs_viewport_push();
		gs_projection_push();
		gs_ortho((float)ox0, (float)ox1, (float)oy0, (float)oy1, -100.0f, 100.0f);
		gs_set_viewport(0, 0, (int)cx, (int)cy);
		if (draw_frame) {
			vec4 frame;
			vec4_set(&frame, 0.22f, 0.22f, 0.28f, 1.0f);
			solid_pass(frame, [&] {
				const double t = 1.0 * k;
				line(-0.5 * t, -0.5 * t, bw + 0.5 * t, -0.5 * t, t);
				line(bw + 0.5 * t, -0.5 * t, bw + 0.5 * t, bh + 0.5 * t, t);
				line(bw + 0.5 * t, bh + 0.5 * t, -0.5 * t, bh + 0.5 * t, t);
				line(-0.5 * t, bh + 0.5 * t, -0.5 * t, -0.5 * t, t);
			});
		}
		if (has_el && !el_boxes.empty())
			draw_element_outlines(el_boxes, el_sel_id, k);
		if (has_sel) {
			draw_selection(sel, k, sel_is_el);
			w->selection_draws++;
		}
		if (has_guides)
			draw_guides(gx, gy, bw, bh, k);
		gs_projection_pop();
		gs_viewport_pop();
	}
	if (c)
		obs_canvas_release(c);
}

} // namespace

#ifndef _WIN32
// ---- Linux (D529): X11 windows (XWayland on Wayland desktops), same contract as the Win32 code below. The studio runs
// on Qt's xcb platform, so its preview slot is an X window and an embedded preview is an X child window of it. One UI
// thread owns its own X connection; RPC tasks reach it through a pipe. Mouse editing works as on Windows (an X button
// press grabs the pointer until release, as SetCapture does). Placement is a request: Wayland compositors (Hyprland)
// place stand-alone windows themselves.
namespace {

::Display *g_dpy = nullptr; // the UI thread's connection
int g_wake[2] = {-1, -1};   // task pipe: RPC threads write a byte, the UI thread drains it
std::mutex g_tasks_m;
std::deque<std::function<void()>> g_tasks;
bool g_quit = false; // under g_tasks_m
::Atom g_wm_delete = 0, g_wm_protocols = 0;
std::atomic<int> g_x_errors{0};

// Xlib's default error handler ends the process; a window that vanished under us (the studio closed) must not.
int x_error(::Display *, XErrorEvent *e)
{
	if (g_x_errors.fetch_add(1) < 20)
		hlog::warn("preview: X11 error %d (request %d) ignored", (int)e->error_code, (int)e->request_code);
	return 0;
}

bool x_attrs(unsigned long win, XWindowAttributes &a)
{
	return g_dpy && win && XGetWindowAttributes(g_dpy, (::Window)win, &a) != 0;
}

pedit::View view_of(const Previews::Win *w)
{
	XWindowAttributes a = {};
	x_attrs(w->xwin, a);
	uint32_t bw = 0, bh = 0;
	obs_canvas_t *c = nullptr;
	canvas_base(w->canvas, bw, bh, &c);
	if (c)
		obs_canvas_release(c);
	return pedit::fit_view(a.width, a.height, bw, bh, update_dpi(w));
}

pedit::Mods mods_of(unsigned int state)
{
	pedit::Mods m;
	m.shift = (state & ShiftMask) != 0;
	m.alt = (state & Mod1Mask) != 0;
	return m;
}

void update_drawing(Previews::Win *w)
{
	if (!w || !w->display || !w->xwin)
		return;
	XWindowAttributes a = {};
	const bool want = w->never_show || (x_attrs(w->xwin, a) && a.map_state == IsViewable && a.width > 0 && a.height > 0);
	if (want == w->drawing.load())
		return;
	w->drawing = want;
	obs_display_set_enabled(w->display, want);
}

void drop_display(Previews::Win *w)
{
	if (w->owner)
		w->owner->editor().cancel(w->canvas);
	if (w->display) {
		obs_display_remove_draw_callback(w->display, draw_cb, w);
		obs_display_destroy(w->display);
		w->display = nullptr;
	}
}

void close_win(Previews::Win *w)
{
	if (!w || !w->xwin)
		return;
	drop_display(w);
	XDestroyWindow(g_dpy, (::Window)w->xwin);
	XFlush(g_dpy);
	w->xwin = 0;
	w->parent = 0;
}

json::Value win_json(const Previews::Win *w)
{
	json::Value o = json::Value::object();
	o.set("canvas", w->canvas);
	XWindowAttributes a = {};
	const bool open = x_attrs(w->xwin, a);
	o.set("open", open);
	if (open) {
		o.set("width", a.width);
		o.set("height", a.height);
		int x = a.x, y = a.y;
		::Window child = 0;
		XTranslateCoordinates(g_dpy, (::Window)w->xwin, a.root, 0, 0, &x, &y, &child);
		o.set("x", x);
		o.set("y", y);
		o.set("display", w->screen);
		o.set("shown", a.map_state != IsUnmapped);  // its own map request
		o.set("visible", a.map_state == IsViewable); // and every parent's
		o.set("selectionDraws", (double)w->selection_draws.load());
		o.set("drawing", w->drawing.load());
	}
	return o;
}

obs_display_t *make_display(Previews::Win *w, uint32_t cx, uint32_t cy)
{
	struct gs_init_data gid = {};
	gid.cx = std::max<uint32_t>(1, cx);
	gid.cy = std::max<uint32_t>(1, cy);
	gid.format = GS_BGRA;
	gid.zsformat = GS_ZS_NONE;
	gid.window.id = (uint32_t)w->xwin;
	gid.window.display = obsrt::x_display(); // the connection libobs draws with (same X server, any connection)
	obs_display_t *d = obs_display_create(&gid, 0xFF101010);
	if (d)
		obs_display_add_draw_callback(d, draw_cb, w);
	return d;
}

const long kEvents = StructureNotifyMask | ExposureMask | ButtonPressMask | ButtonReleaseMask | PointerMotionMask;

void set_cursor(Previews::Win *w, pedit::Cursor c)
{
	static std::map<int, ::Cursor> cache;
	unsigned int shape = XC_left_ptr;
	switch (c) {
	case pedit::Cursor::Move: shape = XC_fleur; break;
	case pedit::Cursor::SizeNWSE: shape = XC_bottom_right_corner; break;
	case pedit::Cursor::SizeNESW: shape = XC_bottom_left_corner; break;
	case pedit::Cursor::SizeWE: shape = XC_sb_h_double_arrow; break;
	case pedit::Cursor::SizeNS: shape = XC_sb_v_double_arrow; break;
	case pedit::Cursor::Rotate: shape = XC_hand2; break;
	default: break;
	}
	::Cursor &cur = cache[(int)shape];
	if (!cur)
		cur = XCreateFontCursor(g_dpy, shape);
	XDefineCursor(g_dpy, (::Window)w->xwin, cur);
}

} // namespace

Previews::Previews(bool headless, pedit::Backend edit) : headless_(headless), editor_(std::move(edit))
{
	ui_ = std::thread([this] { ui_loop(); });
	std::unique_lock<std::mutex> l(m_);
	cv_.wait(l, [this] { return ready_; });
}

Previews::~Previews()
{
	close_all();
	{
		std::lock_guard<std::mutex> l(g_tasks_m);
		g_quit = true;
	}
	if (g_wake[1] >= 0) {
		const char b = 1;
		ssize_t n = write(g_wake[1], &b, 1);
		(void)n;
	}
	if (ui_.joinable())
		ui_.join();
	for (auto &kv : wins_)
		delete kv.second;
}

static thread_local bool t_preview_ui = false;

bool Previews::on_ui_thread()
{
	return t_preview_ui;
}

void Previews::ui_loop()
{
	t_preview_ui = true;
	XSetErrorHandler(x_error);
	g_dpy = XOpenDisplay(nullptr);
	if (g_dpy) {
		g_wm_delete = XInternAtom(g_dpy, "WM_DELETE_WINDOW", False);
		g_wm_protocols = XInternAtom(g_dpy, "WM_PROTOCOLS", False);
	} else {
		hlog::warn("preview: no X11 display (DISPLAY unset); preview windows cannot open");
	}
	if (pipe2(g_wake, O_CLOEXEC | O_NONBLOCK) != 0)
		hlog::error("preview: task pipe failed; the preview thread cannot take work");
	{
		std::lock_guard<std::mutex> l(m_);
		ui_tid_ = GetCurrentThreadId();
		ready_ = true;
	}
	cv_.notify_all();
	using clk = std::chrono::steady_clock;
	auto next_refresh = clk::now();
	bool quit = false;
	while (!quit) {
		while (g_dpy && XPending(g_dpy) > 0) {
			XEvent e;
			XNextEvent(g_dpy, &e);
			Win *w = nullptr;
			for (auto &kv : wins_)
				if (kv.second->xwin && kv.second->xwin == (unsigned long)e.xany.window)
					w = kv.second;
			if (!w)
				continue;
			switch (e.type) {
			case ConfigureNotify:
				if (w->display && e.xconfigure.width > 0 && e.xconfigure.height > 0)
					obs_display_resize(w->display, (uint32_t)e.xconfigure.width, (uint32_t)e.xconfigure.height);
				update_drawing(w);
				break;
			case MapNotify:
				if (w->never_show) { // headless embedded: never seen (as WM_WINDOWPOSCHANGING on Windows)
					XUnmapWindow(g_dpy, (::Window)w->xwin);
					hlog::warn("preview %s: headless, an embedded preview was made visible; hidden again", w->canvas.c_str());
				}
				update_drawing(w);
				break;
			case UnmapNotify:
				update_drawing(w);
				break;
			case DestroyNotify: // also when the embedding studio window goes away
				drop_display(w);
				w->xwin = 0;
				w->parent = 0;
				break;
			case ClientMessage:
				if ((::Atom)e.xclient.message_type == g_wm_protocols && (::Atom)e.xclient.data.l[0] == g_wm_delete)
					close_win(w);
				break;
			case ButtonPress:
				if (e.xbutton.button == Button1 && w->owner)
					w->owner->editor().down(w->canvas, view_of(w), e.xbutton.x, e.xbutton.y, mods_of(e.xbutton.state));
				break;
			case MotionNotify:
				if (!w->owner)
					break;
				if ((e.xmotion.state & Button1Mask) && w->owner->editor().dragging(w->canvas))
					w->owner->editor().move(w->canvas, view_of(w), e.xmotion.x, e.xmotion.y, mods_of(e.xmotion.state));
				else
					set_cursor(w, w->owner->editor().hover(w->canvas, view_of(w), e.xmotion.x, e.xmotion.y,
										 mods_of(e.xmotion.state)));
				break;
			case ButtonRelease:
				if (e.xbutton.button == Button1 && w->owner)
					w->owner->editor().up(w->canvas, view_of(w), e.xbutton.x, e.xbutton.y, mods_of(e.xbutton.state));
				break;
			default:
				break;
			}
		}
		bool dragging = false;
		for (auto &kv : wins_)
			if (kv.second->xwin && kv.second->owner && kv.second->owner->editor().dragging(kv.second->canvas)) {
				kv.second->owner->editor().flush(kv.second->canvas); // the newest drag point reaches libobs (kDragTimer)
				dragging = true;
			}
		if (clk::now() >= next_refresh) { // kRefreshTimer: placement re-read and the idle-load check
			for (auto &kv : wins_)
				if (kv.second->xwin && kv.second->owner) {
					update_drawing(kv.second);
					kv.second->owner->editor().refresh(kv.second->canvas);
				}
			next_refresh = clk::now() + std::chrono::milliseconds(200);
		}
		if (g_dpy)
			XFlush(g_dpy);
		pollfd fds[2] = {{g_dpy ? ConnectionNumber(g_dpy) : -1, POLLIN, 0}, {g_wake[0], POLLIN, 0}};
		poll(fds, 2, dragging ? 16 : 200);
		if (g_wake[0] >= 0 && (fds[1].revents & POLLIN)) {
			char buf[64];
			while (read(g_wake[0], buf, sizeof buf) > 0) {
			}
		}
		std::deque<std::function<void()>> run;
		{
			std::lock_guard<std::mutex> l(g_tasks_m);
			run.swap(g_tasks);
			quit = g_quit;
		}
		for (auto &fn : run)
			fn();
	}
	for (auto &kv : wins_)
		close_win(kv.second);
	if (g_dpy)
		XCloseDisplay(g_dpy);
	g_dpy = nullptr;
}

json::Value Previews::run_on_ui(std::function<json::Value()> fn)
{
	auto prom = std::make_shared<std::promise<json::Value>>();
	auto fut = prom->get_future();
	{
		std::lock_guard<std::mutex> l(g_tasks_m);
		if (g_quit || g_wake[1] < 0)
			throw rpc::Error(rpc::INTERNAL, "preview thread unavailable");
		g_tasks.push_back([fn, prom] {
			try {
				prom->set_value(fn());
			} catch (...) {
				prom->set_exception(std::current_exception());
			}
		});
	}
	const char b = 1;
	ssize_t n = write(g_wake[1], &b, 1);
	(void)n;
	if (fut.wait_for(std::chrono::seconds(10)) != std::future_status::ready)
		throw rpc::Error(rpc::UNAVAILABLE, "preview thread timeout");
	return fut.get();
}

json::Value Previews::open(const OpenArgs &a)
{
	if (headless_ && !a.parent)
		throw rpc::Error(rpc::CONFLICT, "headless (--headless / UJWALAM_HEADLESS=1): no preview windows");
	return run_on_ui([this, a]() -> json::Value {
		if (!g_dpy)
			throw rpc::Error(rpc::CONFLICT, "no X11 display: preview windows need an X server (XWayland on Wayland)");
		if (a.parent)
			return open_embedded(a);
		auto found = wins_.find(a.canvas);
		if (found != wins_.end() && found->second->xwin) {
			if (found->second->parent) // embedded one: a plain open replaces it with a window of its own
				close_win(found->second);
			else {
				XMapRaised(g_dpy, (::Window)found->second->xwin);
				return win_json(found->second);
			}
		}
		Win *&w = wins_[a.canvas];
		if (!w) {
			w = new Win;
			w->canvas = a.canvas;
			w->owner = this;
		}
		uint32_t bw = 0, bh = 0;
		obs_canvas_t *c = nullptr;
		canvas_base(a.canvas, bw, bh, &c);
		if (c)
			obs_canvas_release(c);
		if (!bw || !bh)
			throw rpc::Error(rpc::CONFLICT, "canvas " + a.canvas + " does not exist (load a project with it first)");
		int cw = a.width, ch = a.height;
		if (cw <= 0 || ch <= 0) { // default: 540 px on the short side, canvas aspect
			double s = 540.0 / std::min(bw, bh);
			cw = (int)(bw * s);
			ch = (int)(bh * s);
		}
		const int scr = DefaultScreen(g_dpy);
		const long sw = DisplayWidth(g_dpy, scr), sh = DisplayHeight(g_dpy, scr);
		const long x0 = a.x >= 0 ? a.x : (a.canvas == "H" ? 16 : sw - cw - 16), y0 = a.y >= 0 ? a.y : 16;
		const pplace::Rect placed = pplace::fit_in({0, 0, sw, sh}, {x0, y0, cw, ch});
		const ::Window win = XCreateSimpleWindow(g_dpy, RootWindow(g_dpy, scr), (int)placed.x, (int)placed.y,
							 (unsigned)placed.w, (unsigned)placed.h, 0, BlackPixel(g_dpy, scr),
							 BlackPixel(g_dpy, scr));
		if (!win)
			throw rpc::Error(rpc::INTERNAL, "XCreateWindow failed");
		const std::string title =
			"Ujwalam preview - " + a.canvas + " (" + std::to_string(bw) + "x" + std::to_string(bh) + ")";
		XStoreName(g_dpy, win, title.c_str());
		XClassHint cls = {const_cast<char *>("ujwalam-preview"), const_cast<char *>("ujwalam")};
		XSetClassHint(g_dpy, win, &cls);
		XSetWMProtocols(g_dpy, win, &g_wm_delete, 1);
		XSelectInput(g_dpy, win, kEvents);
		if (a.topmost) {
			::Atom state = XInternAtom(g_dpy, "_NET_WM_STATE", False), above = XInternAtom(g_dpy, "_NET_WM_STATE_ABOVE", False);
			XChangeProperty(g_dpy, win, state, XA_ATOM, 32, PropModeReplace, (unsigned char *)&above, 1);
		}
		w->xwin = (unsigned long)win;
		w->parent = 0;
		w->never_show = false;
		XSync(g_dpy, False);
		w->display = make_display(w, (uint32_t)placed.w, (uint32_t)placed.h);
		if (!w->display) {
			XDestroyWindow(g_dpy, win);
			w->xwin = 0;
			throw rpc::Error(rpc::INTERNAL, "obs_display_create failed");
		}
		w->screen = "main display";
		XMapRaised(g_dpy, win);
		XFlush(g_dpy);
		hlog::info("preview opened: %s %dx%d at %ld,%ld (X11)", a.canvas.c_str(), (int)placed.w, (int)placed.h,
			   placed.x, placed.y);
		return win_json(w);
	});
}

json::Value Previews::open_embedded(const OpenArgs &a)
{
	const unsigned long parent = (unsigned long)a.parent;
	XWindowAttributes pa = {};
	if (!x_attrs(parent, pa))
		throw rpc::Error(rpc::INVALID_PARAMS, "parent is not a window");
	if (headless_ && pa.map_state == IsViewable)
		throw rpc::Error(rpc::CONFLICT, "headless (--headless / UJWALAM_HEADLESS=1): an embedded preview needs a hidden parent window");
	if (a.width <= 0 || a.height <= 0 || a.x < 0 || a.y < 0)
		throw rpc::Error(rpc::INVALID_PARAMS, "an embedded preview needs x, y, width and height");
	uint32_t bw = 0, bh = 0;
	obs_canvas_t *c = nullptr;
	canvas_base(a.canvas, bw, bh, &c);
	if (c)
		obs_canvas_release(c);
	if (!bw || !bh)
		throw rpc::Error(rpc::CONFLICT, "canvas " + a.canvas + " does not exist (load a project with it first)");
	Win *&w = wins_[a.canvas];
	if (!w) {
		w = new Win;
		w->canvas = a.canvas;
		w->owner = this;
	}
	if (w->xwin && w->parent == parent) { // same slot: move / resize only
		XMoveResizeWindow(g_dpy, (::Window)w->xwin, a.x, a.y, (unsigned)a.width, (unsigned)a.height);
		XFlush(g_dpy);
		return win_json(w);
	}
	close_win(w);
	const int scr = DefaultScreen(g_dpy);
	const ::Window win = XCreateSimpleWindow(g_dpy, (::Window)parent, a.x, a.y, (unsigned)a.width, (unsigned)a.height, 0,
						 BlackPixel(g_dpy, scr), BlackPixel(g_dpy, scr));
	if (!win)
		throw rpc::Error(rpc::INTERNAL, "XCreateWindow (embedded) failed");
	XSelectInput(g_dpy, win, kEvents);
	w->xwin = (unsigned long)win;
	w->parent = parent;
	w->never_show = headless_;
	XSync(g_dpy, False);
	w->display = make_display(w, (uint32_t)a.width, (uint32_t)a.height);
	if (!w->display) {
		XDestroyWindow(g_dpy, win);
		w->xwin = 0;
		w->parent = 0;
		throw rpc::Error(rpc::INTERNAL, "obs_display_create failed");
	}
	w->screen = "embedded";
	if (!w->never_show)
		XMapWindow(g_dpy, win);
	XFlush(g_dpy);
	hlog::info("preview embedded: %s %dx%d in the studio window (X11)", a.canvas.c_str(), a.width, a.height);
	return win_json(w);
}

json::Value Previews::focus(const std::string &canvas)
{
	return run_on_ui([this, canvas]() -> json::Value {
		auto it = wins_.find(canvas);
		if (it == wins_.end() || !it->second->xwin)
			throw rpc::Error(rpc::CONFLICT, "preview " + canvas + " is not open");
		if (it->second->parent)
			XRaiseWindow(g_dpy, (::Window)it->second->xwin);
		else
			XMapRaised(g_dpy, (::Window)it->second->xwin);
		XFlush(g_dpy);
		return win_json(it->second);
	});
}

json::Value Previews::close(const std::string &canvas)
{
	return run_on_ui([this, canvas]() -> json::Value {
		auto it = wins_.find(canvas);
		if (it != wins_.end())
			close_win(it->second);
		json::Value o = json::Value::object();
		o.set("canvas", canvas);
		o.set("open", false);
		return o;
	});
}

json::Value Previews::list()
{
	return run_on_ui([this]() -> json::Value {
		json::Value a = json::Value::array();
		for (auto &kv : wins_)
			a.push(win_json(kv.second));
		json::Value r = json::Value::object();
		r.set("previews", std::move(a));
		return r;
	});
}

json::Value Previews::test_parent(const std::string &action, const std::string &canvas)
{
	return run_on_ui([this, action, canvas]() -> json::Value {
		if (!g_dpy)
			throw rpc::Error(rpc::CONFLICT, "no X11 display");
		if (action == "create") {
			if (!test_parent_) { // never mapped: never seen
				const int scr = DefaultScreen(g_dpy);
				test_parent_ = (void *)(uintptr_t)XCreateSimpleWindow(g_dpy, RootWindow(g_dpy, scr), 0, 0, 640, 400, 0,
										    BlackPixel(g_dpy, scr), BlackPixel(g_dpy, scr));
				XSync(g_dpy, False);
			}
			if (!test_parent_)
				throw rpc::Error(rpc::INTERNAL, "XCreateWindow (test parent) failed");
			json::Value o = json::Value::object();
			o.set("parent", std::to_string(reinterpret_cast<uintptr_t>(test_parent_)));
			return o;
		}
		if (action == "destroy") {
			if (test_parent_)
				XDestroyWindow(g_dpy, (::Window)(uintptr_t)test_parent_);
			XSync(g_dpy, False);
			test_parent_ = nullptr;
			return json::Value::object();
		}
		auto it = wins_.find(canvas);
		if (it == wins_.end() || !it->second->xwin)
			throw rpc::Error(rpc::CONFLICT, "no open preview for canvas " + canvas);
		if (action == "show-child" || action == "setpos-child" || action == "style-child")
		{
			XMapWindow(g_dpy, (::Window)it->second->xwin); // X11 has one way to show a window
			if (it->second->never_show) { // headless embedded: undone at once (WM_WINDOWPOSCHANGING on Windows)
				XUnmapWindow(g_dpy, (::Window)it->second->xwin);
				hlog::warn("preview %s: headless, an embedded preview was made visible; hidden again", canvas.c_str());
			}
		} else
			throw rpc::Error(rpc::INVALID_PARAMS, "action must be create, destroy, show-child, setpos-child or style-child");
		XSync(g_dpy, False);
		return win_json(it->second);
	});
}

void Previews::close_all()
{
	if (!ui_tid_)
		return;
	try {
		run_on_ui([this]() -> json::Value {
			for (auto &kv : wins_)
				close_win(kv.second);
			if (test_parent_ && g_dpy)
				XDestroyWindow(g_dpy, (::Window)(uintptr_t)test_parent_);
			test_parent_ = nullptr;
			return json::Value();
		});
	} catch (...) {
	}
}
#else
namespace {

// The letterbox/overscan of a preview window right now (draw_cb's math, from the client size and the canvas size).
pedit::View view_of(const Previews::Win *w)
{
	RECT r;
	GetClientRect(w->hwnd, &r);
	uint32_t bw = 0, bh = 0;
	obs_canvas_t *c = nullptr;
	canvas_base(w->canvas, bw, bh, &c);
	if (c)
		obs_canvas_release(c);
	return pedit::fit_view(r.right, r.bottom, bw, bh, update_dpi(w));
}

pedit::Mods mods_of(WPARAM wp)
{
	pedit::Mods m;
	m.shift = (wp & MK_SHIFT) != 0;
	m.alt = GetKeyState(VK_MENU) < 0;
	return m;
}

// Turns the preview's drawing off while it cannot be seen and on again when it can (idle load, 2026-11-18). Called on
// size and show changes and by the 200 ms refresh timer, which also catches a hidden or minimised parent (a child gets
// no message then). Headless embedded previews (never_show) keep drawing: tests count their selection boxes.
void update_drawing(Previews::Win *w)
{
	if (!w || !w->display || !w->hwnd)
		return;
	RECT r = {};
	GetClientRect(w->hwnd, &r);
	HWND root = GetAncestor(w->hwnd, GA_ROOT);
	bool want = w->never_show ||
		    (IsWindowVisible(w->hwnd) && !(root && IsIconic(root)) && r.right > 0 && r.bottom > 0);
	if (want == w->drawing.load())
		return;
	w->drawing = want;
	obs_display_set_enabled(w->display, want);
}

// Embedded previews share an attached Win32 input state with the parent studio window; return keyboard focus to
// the visible top-level studio window so Ctrl+Z and studio shortcuts never get trapped on the preview child HWND.
void ensure_studio_focus(const Previews::Win *w)
{
	if (!w || !w->parent || w->never_show || !w->hwnd)
		return;
	HWND root = GetAncestor(w->hwnd, GA_ROOT);
	if (!root || root == w->hwnd || !IsWindowVisible(root) || IsIconic(root))
		return;
	const HWND focused = GetFocus();
	if (!focused || focused == w->hwnd || focused == w->parent)
		SetFocus(root);
	if (GetForegroundWindow() != root)
		SetForegroundWindow(root);
}

LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
	auto *w = reinterpret_cast<Previews::Win *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
	// Mouse editing (preview_edit.h). The editor ignores every event while flag preview-edit is off. Capture keeps
	// the drag going outside the window.
	switch (msg) {
	case WM_LBUTTONDOWN:
		if (w && w->parent && !w->never_show)
			ensure_studio_focus(w);
		if (w && w->owner && w->owner->editor().down(w->canvas, view_of(w), GET_X_LPARAM(lp), GET_Y_LPARAM(lp), mods_of(wp))) {
			if (w->owner->editor().dragging(w->canvas)) {
				SetCapture(hwnd);
				SetTimer(hwnd, kDragTimer, 16, nullptr); // the newest drag point reaches libobs even when the mouse rests
			}
			return 0;
		}
		break;
	case WM_MOUSEMOVE:
		if (w && w->owner && (wp & MK_LBUTTON) && w->owner->editor().dragging(w->canvas)) {
			w->owner->editor().move(w->canvas, view_of(w), GET_X_LPARAM(lp), GET_Y_LPARAM(lp), mods_of(wp));
			return 0;
		}
		break;
	case WM_LBUTTONUP: {
		bool used = w && w->owner && w->owner->editor().up(w->canvas, view_of(w), GET_X_LPARAM(lp), GET_Y_LPARAM(lp), mods_of(wp));
		KillTimer(hwnd, kDragTimer);
		if (GetCapture() == hwnd)
			ReleaseCapture(); // after up(): the WM_CAPTURECHANGED it sends finds no drag to cancel
		if (w && w->parent && !w->never_show)
			ensure_studio_focus(w);
		if (used)
			return 0;
		break;
	}
	case WM_SETFOCUS:
		if (w && w->parent && !w->never_show) {
			ensure_studio_focus(w);
			return 0;
		}
		break;
	case WM_SETCURSOR: // over the selected layer: move / size / rotate cursors like OBS and Meld (D330)
		if (w && w->owner && LOWORD(lp) == HTCLIENT) {
			POINT pt;
			if (GetCursorPos(&pt) && ScreenToClient(hwnd, &pt)) {
				pedit::Mods m;
				m.shift = GetKeyState(VK_SHIFT) < 0;
				m.alt = GetKeyState(VK_MENU) < 0;
				LPCWSTR id = nullptr;
				switch (w->owner->editor().hover(w->canvas, view_of(w), pt.x, pt.y, m)) {
				case pedit::Cursor::Move: id = IDC_SIZEALL; break;
				case pedit::Cursor::SizeNWSE: id = IDC_SIZENWSE; break;
				case pedit::Cursor::SizeNESW: id = IDC_SIZENESW; break;
				case pedit::Cursor::SizeWE: id = IDC_SIZEWE; break;
				case pedit::Cursor::SizeNS: id = IDC_SIZENS; break;
				case pedit::Cursor::Rotate: id = IDC_HAND; break;
				default: break;
				}
				if (id) {
					SetCursor(LoadCursorW(nullptr, id));
					return TRUE;
				}
			}
		}
		break;
	case WM_CAPTURECHANGED: // capture taken away mid-drag: the layer goes back to where the drag began
		KillTimer(hwnd, kDragTimer);
		if (w && w->owner)
			w->owner->editor().cancel(w->canvas);
		return 0;
	case WM_TIMER:
		if (wp == kRefreshTimer && w && w->owner) {
			if (w->never_show && (GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_VISIBLE)) {
				ShowWindow(hwnd, SW_HIDE);
				hlog::warn("preview %s: headless, an embedded preview was made visible; hidden again", w->canvas.c_str());
			}
			update_drawing(w);
			w->owner->editor().refresh(w->canvas);
			return 0;
		}
		if (wp == kDragTimer) {
			if (w && w->owner && w->owner->editor().dragging(w->canvas))
				w->owner->editor().flush(w->canvas);
			else
				KillTimer(hwnd, kDragTimer);
			return 0;
		}
		break;
	}
	switch (msg) {
	case WM_SIZE:
		update_dpi(w);
		if (w && w->display) {
			RECT r;
			GetClientRect(hwnd, &r);
			if (r.right > 0 && r.bottom > 0)
				obs_display_resize(w->display, (uint32_t)r.right, (uint32_t)r.bottom);
			update_drawing(w);
		}
		return 0;
	case WM_DPICHANGED:
		update_dpi(w);
		break;
	case WM_WINDOWPOSCHANGED: // shown or hidden through SetWindowPos / ShowWindow; DefWindowProc still sends WM_SIZE
		update_drawing(w);
		break;
	case WM_ERASEBKGND:
		return 1;
	case WM_WINDOWPOSCHANGING: // headless embedded: SetWindowPos(SWP_SHOWWINDOW) is dropped (ShowWindow under a hidden
				   // parent sets WS_VISIBLE without it: the refresh timer takes that away, measured 2026-11-11)
		if (w && w->never_show)
			reinterpret_cast<WINDOWPOS *>(lp)->flags &= ~SWP_SHOWWINDOW;
		break;
	case WM_STYLECHANGING: // and WS_VISIBLE set through SetWindowLongPtr (the refresh timer is the last resort)
		if (w && w->never_show && wp == (WPARAM)GWL_STYLE)
			reinterpret_cast<STYLESTRUCT *>(lp)->styleNew &= ~WS_VISIBLE;
		break;
	case WM_MOUSEACTIVATE: // embedded child (studio slot): a click leaves activation to the studio window, as before
		if (w && w->parent)
			return MA_NOACTIVATE;
		break; // a stand-alone preview is a normal window and activates on a click (D316)
	case WM_CLOSE:
		if (w && w->display) {
			obs_display_remove_draw_callback(w->display, draw_cb, w);
			obs_display_destroy(w->display);
			w->display = nullptr;
		}
		DestroyWindow(hwnd);
		return 0;
	case WM_DESTROY: // also reached when an embedding parent window (the studio shell) is destroyed
		if (w && w->owner)
			w->owner->editor().cancel(w->canvas);
		if (w && w->display) {
			obs_display_remove_draw_callback(w->display, draw_cb, w);
			obs_display_destroy(w->display);
			w->display = nullptr;
		}
		break;
	case WM_NCDESTROY:
		if (w) {
			w->hwnd = nullptr;
			SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
		}
		break;
	}
	return DefWindowProcW(hwnd, msg, wp, lp);
}

struct Display {
	std::wstring device; // \\.\DISPLAYn
	RECT work = {};
};

// The display a stand-alone preview opens on (D316): the one under the given point, else the main display, like any
// normal window. The second-display preference and the "one display" refusal (D191 window part) are gone.
Display display_at(bool given, LONG x, LONG y)
{
	Display d;
	MONITORINFOEXW mi = {};
	mi.cbSize = sizeof(mi);
	const POINT at = given ? POINT{x, y} : POINT{0, 0};
	if (GetMonitorInfoW(MonitorFromPoint(at, MONITOR_DEFAULTTOPRIMARY), &mi)) {
		d.device = mi.szDevice;
		d.work = mi.rcWork;
	} else
		SystemParametersInfoW(SPI_GETWORKAREA, 0, &d.work, 0);
	return d;
}

std::string narrow(const std::wstring &w)
{
	std::string s;
	for (wchar_t c : w)
		s += (c < 128) ? (char)c : '?';
	return s;
}

// Brings a stand-alone preview to the front like a normal window (D316): restores it if minimised and asks Windows to
// make it the foreground window (Windows may refuse that from a background process; the window is raised anyway).
void raise_window(HWND hwnd)
{
	if (IsIconic(hwnd))
		ShowWindow(hwnd, SW_RESTORE);
	SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
	SetForegroundWindow(hwnd);
}

} // namespace

Previews::Previews(bool headless, pedit::Backend edit) : headless_(headless), editor_(std::move(edit))
{
	ui_ = std::thread([this] { ui_loop(); });
	std::unique_lock<std::mutex> l(m_);
	cv_.wait(l, [this] { return ready_; });
}

Previews::~Previews()
{
	close_all();
	if (ui_tid_)
		PostThreadMessageW(ui_tid_, WM_QUIT, 0, 0);
	if (ui_.joinable())
		ui_.join();
	for (auto &kv : wins_)
		delete kv.second;
}

static thread_local bool t_preview_ui = false;

bool Previews::on_ui_thread()
{
	return t_preview_ui;
}

void Previews::ui_loop()
{
	t_preview_ui = true;
	SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
	WNDCLASSEXW wc = {sizeof(wc)};
	wc.lpfnWndProc = wnd_proc;
	wc.hInstance = GetModuleHandleW(nullptr);
	wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
	wc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
	wc.lpszClassName = kClass;
	RegisterClassExW(&wc);
	MSG msg;
	PeekMessageW(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE); // create the thread message queue
	{
		std::lock_guard<std::mutex> l(m_);
		ui_tid_ = GetCurrentThreadId();
		ready_ = true;
	}
	cv_.notify_all();
	// Pump diagnostics (2026-11-26, studio click freezes): the embedded preview windows are children of the studio
	// window, so Windows shares one input state between this thread and the studio's GUI thread. While this thread
	// handles one message, input for the studio can wait too. A message or task that holds the thread 100 ms or more is
	// logged (at most one line per 5 s, with the largest and the count in between).
	using clk = std::chrono::steady_clock;
	auto last_log = clk::now() - std::chrono::seconds(10);
	long long worst_ms = 0;
	UINT worst_msg = 0;
	int slow = 0;
	while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
		const auto t0 = clk::now();
		const UINT m = msg.message;
		if (msg.hwnd == nullptr && msg.message == WM_APP_RUN) {
			auto *fn = reinterpret_cast<std::function<void()> *>(msg.lParam);
			(*fn)();
			delete fn;
		} else {
			TranslateMessage(&msg);
			DispatchMessageW(&msg);
		}
		const auto t1 = clk::now();
		const long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(t1 - t0).count();
		if (ms >= 100) {
			slow++;
			if (ms > worst_ms) {
				worst_ms = ms;
				worst_msg = m;
			}
			if (t1 - last_log >= std::chrono::seconds(5)) {
				hlog::warn("preview thread: a message held the window thread %lld ms (msg 0x%04x%s); %d slow since the last line",
					   worst_ms, worst_msg, worst_msg == WM_APP_RUN ? " = an RPC task" : "", slow);
				last_log = t1;
				worst_ms = 0;
				slow = 0;
			}
		}
	}
}

json::Value Previews::run_on_ui(std::function<json::Value()> fn)
{
	auto prom = std::make_shared<std::promise<json::Value>>();
	auto fut = prom->get_future();
	auto *task = new std::function<void()>([fn, prom] {
		try {
			prom->set_value(fn());
		} catch (...) {
			prom->set_exception(std::current_exception());
		}
	});
	if (!PostThreadMessageW(ui_tid_, WM_APP_RUN, 0, (LPARAM)task)) {
		delete task;
		throw rpc::Error(rpc::INTERNAL, "preview thread unavailable");
	}
	if (fut.wait_for(std::chrono::seconds(10)) != std::future_status::ready)
		throw rpc::Error(rpc::UNAVAILABLE, "preview thread timeout");
	return fut.get();
}

static json::Value win_json(const Previews::Win *w)
{
	json::Value o = json::Value::object();
	o.set("canvas", w->canvas);
	bool open = w->hwnd && IsWindow(w->hwnd);
	o.set("open", open);
	if (open) {
		RECT r;
		GetClientRect(w->hwnd, &r);
		o.set("width", (int)r.right);
		o.set("height", (int)r.bottom);
		RECT wr;
		GetWindowRect(w->hwnd, &wr);
		o.set("x", (int)wr.left);
		o.set("y", (int)wr.top);
		o.set("display", w->screen);
		o.set("shown", (GetWindowLongPtrW(w->hwnd, GWL_STYLE) & WS_VISIBLE) != 0); // its own WS_VISIBLE
		o.set("visible", IsWindowVisible(w->hwnd) != FALSE);                      // and every parent's
		o.set("selectionDraws", (double)w->selection_draws.load());
		o.set("drawing", w->drawing.load()); // false while it cannot be seen (display disabled)
	}
	return o;
}

json::Value Previews::open(const OpenArgs &a)
{
	// Headless: no window of our own. An embedded preview into a hidden studio window is allowed (LU4, D346: the
	// studio-swap tests re-embed previews with no window on screen); open_embedded refuses a visible parent.
	if (headless_ && !a.parent)
		throw rpc::Error(rpc::CONFLICT, "headless (--headless / UJWALAM_HEADLESS=1): no preview windows");
	return run_on_ui([this, a]() -> json::Value {
		if (a.parent)
			return open_embedded(a);
		auto found = wins_.find(a.canvas);
		if (found != wins_.end() && found->second->hwnd && IsWindow(found->second->hwnd)) {
			if (found->second->parent) // embedded one: a plain open replaces it with a window of its own
				SendMessageW(found->second->hwnd, WM_CLOSE, 0, 0);
			else {
				raise_window(found->second->hwnd);
				return win_json(found->second);
			}
		}
		const bool given = a.x >= 0 && a.y >= 0;
		const Display disp = display_at(given, a.x, a.y);
		Win *&w = wins_[a.canvas];
		if (!w) {
			w = new Win;
			w->canvas = a.canvas;
			w->owner = this;
		}
		uint32_t bw = 0, bh = 0;
		obs_canvas_t *c = nullptr;
		canvas_base(a.canvas, bw, bh, &c);
		if (c)
			obs_canvas_release(c);
		if (!bw || !bh)
			throw rpc::Error(rpc::CONFLICT, "canvas " + a.canvas + " does not exist (load a project with it first)");
		int cw = a.width, ch = a.height;
		if (cw <= 0 || ch <= 0) { // default: 540 px on the short side, canvas aspect
			double s = 540.0 / std::min(bw, bh);
			cw = (int)(bw * s);
			ch = (int)(bh * s);
		}
		DWORD style = WS_OVERLAPPEDWINDOW;
		DWORD ex = a.topmost ? WS_EX_TOPMOST : 0; // a normal window: taskbar entry, activates when shown (D316)
		const LONG ww = disp.work.right - disp.work.left, wh = disp.work.bottom - disp.work.top;
		RECT r = {0, 0, cw, ch};
		AdjustWindowRectExForDpi(&r, style, FALSE, ex, GetDpiForSystem());
		LONG fw = r.right - r.left, fh = r.bottom - r.top;
		if (fw > ww || fh > wh) { // shrink the client area (canvas aspect kept) until the frame fits the work area
			double s = std::min((double)ww / fw, (double)wh / fh);
			cw = std::max(1, (int)(cw * s) - 16);
			ch = std::max(1, (int)(ch * s) - 16);
			r = {0, 0, cw, ch};
			AdjustWindowRectExForDpi(&r, style, FALSE, ex, GetDpiForSystem());
			fw = r.right - r.left;
			fh = r.bottom - r.top;
		}
		// Default spot: H at the display's left edge, V at its right edge. A given x/y picks the display under it (a
		// window the user placed on another screen comes back there, else the main display); the whole window is then
		// kept inside that display's work area, so it never hangs off an edge or sits under the taskbar.
		LONG x = a.x >= 0 ? a.x : (a.canvas == "H" ? disp.work.left + 16 : disp.work.right - fw - 16);
		LONG y = a.y >= 0 ? a.y : disp.work.top + 16;
		const pplace::Rect placed = pplace::fit_in({disp.work.left, disp.work.top, ww, wh}, {x, y, fw, fh});
		x = placed.x;
		y = placed.y;
		fw = placed.w;
		fh = placed.h;
		std::wstring title = L"Ujwalam preview - " + std::wstring(a.canvas.begin(), a.canvas.end()) + L" (" +
				     std::to_wstring(bw) + L"x" + std::to_wstring(bh) + L")";
		HWND hwnd = CreateWindowExW(ex, kClass, title.c_str(), style, x, y, fw, fh, nullptr, nullptr,
					    GetModuleHandleW(nullptr), nullptr);
		if (!hwnd)
			throw rpc::Error(rpc::INTERNAL, "CreateWindow failed");
		SetWindowLongPtrW(hwnd, GWLP_USERDATA, (LONG_PTR)w);
		w->hwnd = hwnd;
		update_dpi(w);
		RECT cr;
		GetClientRect(hwnd, &cr);
		struct gs_init_data gid = {};
		gid.cx = (uint32_t)std::max<LONG>(1, cr.right);
		gid.cy = (uint32_t)std::max<LONG>(1, cr.bottom);
		gid.format = GS_BGRA;
		gid.zsformat = GS_ZS_NONE;
		gid.window.hwnd = hwnd;
		w->display = obs_display_create(&gid, 0xFF101010);
		if (!w->display) {
			DestroyWindow(hwnd);
			throw rpc::Error(rpc::INTERNAL, "obs_display_create failed");
		}
		obs_display_add_draw_callback(w->display, draw_cb, w);
		SetTimer(hwnd, kRefreshTimer, 200, nullptr);
		HMONITOR on = MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY);
		MONITORINFOEXW omi = {};
		omi.cbSize = sizeof(omi);
		const bool onMain = GetMonitorInfoW(on, &omi) && (omi.dwFlags & MONITORINFOF_PRIMARY) != 0;
		w->screen = onMain ? "main display " + narrow(disp.device) : "display " + narrow(omi.szDevice);
		// The first ShowWindow in a process started with STARTF_USESHOWWINDOW (Node's windowsHide: true) may
		// take the parent's SW_HIDE instead of ours; this hide call absorbs that, then show as a normal window.
		ShowWindow(hwnd, SW_HIDE);
		ShowWindow(hwnd, SW_SHOWNORMAL);
		UpdateWindow(hwnd);
		SetForegroundWindow(hwnd);
		hlog::info("preview opened: %s %dx%d at %ld,%ld on the %s", a.canvas.c_str(), (int)cr.right,
			   (int)cr.bottom, (long)x, (long)y, w->screen.c_str());
		return win_json(w);
	});
}

// On the UI thread. Child window of the shell's preview slot: no frame, no activation, no taskbar entry.
json::Value Previews::open_embedded(const OpenArgs &a)
{
	HWND parent = reinterpret_cast<HWND>(static_cast<uintptr_t>(a.parent));
	if (!IsWindow(parent))
		throw rpc::Error(rpc::INVALID_PARAMS, "parent is not a window");
	// Headless (tests, LU4): only into a parent whose top-level window is hidden, and the child itself is never shown
	// (Win::never_show), so it stays unseen even when that parent is shown later (Codex review of D346).
	if (headless_ && IsWindowVisible(GetAncestor(parent, GA_ROOT)))
		throw rpc::Error(rpc::CONFLICT, "headless (--headless / UJWALAM_HEADLESS=1): an embedded preview needs a hidden parent window");
	if (a.width <= 0 || a.height <= 0 || a.x < 0 || a.y < 0)
		throw rpc::Error(rpc::INVALID_PARAMS, "an embedded preview needs x, y, width and height");
	// Embedded previews are child windows of the studio's preview slot and follow the studio window wherever it is.
	HMONITOR mon = MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST);
	MONITORINFOEXW mi = {};
	mi.cbSize = sizeof(mi);
	GetMonitorInfoW(mon, &mi);
	uint32_t bw = 0, bh = 0;
	obs_canvas_t *c = nullptr;
	canvas_base(a.canvas, bw, bh, &c);
	if (c)
		obs_canvas_release(c);
	if (!bw || !bh)
		throw rpc::Error(rpc::CONFLICT, "canvas " + a.canvas + " does not exist (load a project with it first)");
	Win *&w = wins_[a.canvas];
	if (!w) {
		w = new Win;
		w->canvas = a.canvas;
		w->owner = this;
	}
	if (w->hwnd && IsWindow(w->hwnd) && w->parent == parent) { // same slot: move / resize only
		SetWindowPos(w->hwnd, nullptr, a.x, a.y, a.width, a.height, SWP_NOZORDER | SWP_NOACTIVATE);
		return win_json(w);
	}
	if (w->hwnd && IsWindow(w->hwnd))
		SendMessageW(w->hwnd, WM_CLOSE, 0, 0);
	HWND hwnd = CreateWindowExW(WS_EX_NOACTIVATE, kClass, L"", WS_CHILD | WS_CLIPSIBLINGS, a.x, a.y, a.width, a.height,
				    parent, nullptr, GetModuleHandleW(nullptr), nullptr);
	if (!hwnd)
		throw rpc::Error(rpc::INTERNAL, "CreateWindow (embedded) failed");
	SetWindowLongPtrW(hwnd, GWLP_USERDATA, (LONG_PTR)w);
	w->hwnd = hwnd;
	w->parent = parent;
	w->never_show = headless_;
	update_dpi(w);
	struct gs_init_data gid = {};
	gid.cx = (uint32_t)a.width;
	gid.cy = (uint32_t)a.height;
	gid.format = GS_BGRA;
	gid.zsformat = GS_ZS_NONE;
	gid.window.hwnd = hwnd;
	w->display = obs_display_create(&gid, 0xFF101010);
	if (!w->display) {
		DestroyWindow(hwnd);
		throw rpc::Error(rpc::INTERNAL, "obs_display_create failed");
	}
	obs_display_add_draw_callback(w->display, draw_cb, w);
	SetTimer(hwnd, kRefreshTimer, 200, nullptr);
	w->screen = "embedded " + narrow(mi.szDevice);
	if (!w->never_show)
		ShowWindow(hwnd, SW_SHOWNOACTIVATE);
	hlog::info("preview embedded: %s %dx%d in the studio window on %s (no focus)", a.canvas.c_str(), a.width, a.height,
		   narrow(mi.szDevice).c_str());
	return win_json(w);
}

json::Value Previews::focus(const std::string &canvas)
{
	return run_on_ui([this, canvas]() -> json::Value {
		auto it = wins_.find(canvas);
		if (it == wins_.end() || !it->second->hwnd || !IsWindow(it->second->hwnd))
			throw rpc::Error(rpc::CONFLICT, "preview " + canvas + " is not open");
		if (it->second->parent) // embedded: a child of the studio window; only its z-order among siblings
			SetWindowPos(it->second->hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
		else
			raise_window(it->second->hwnd);
		return win_json(it->second);
	});
}

json::Value Previews::close(const std::string &canvas)
{
	return run_on_ui([this, canvas]() -> json::Value {
		auto it = wins_.find(canvas);
		if (it != wins_.end() && it->second->hwnd && IsWindow(it->second->hwnd))
			SendMessageW(it->second->hwnd, WM_CLOSE, 0, 0);
		json::Value o = json::Value::object();
		o.set("canvas", canvas);
		o.set("open", false);
		return o;
	});
}

json::Value Previews::list()
{
	return run_on_ui([this]() -> json::Value {
		json::Value a = json::Value::array();
		for (auto &kv : wins_)
			a.push(win_json(kv.second));
		json::Value r = json::Value::object();
		r.set("previews", std::move(a));
		return r;
	});
}

json::Value Previews::test_parent(const std::string &action, const std::string &canvas)
{
	return run_on_ui([this, action, canvas]() -> json::Value {
		if (action == "create") {
			if (!test_parent_ || !IsWindow((HWND)test_parent_)) // WS_POPUP without WS_VISIBLE, off every display: never seen
				test_parent_ = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"STATIC", L"", WS_POPUP, -32000, -32000,
							       640, 400, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
			if (!test_parent_)
				throw rpc::Error(rpc::INTERNAL, "CreateWindow (test parent) failed");
			json::Value o = json::Value::object();
			o.set("parent", std::to_string(reinterpret_cast<uintptr_t>(test_parent_)));
			return o;
		}
		if (action == "destroy") {
			if (test_parent_ && IsWindow((HWND)test_parent_))
				DestroyWindow((HWND)test_parent_);
			test_parent_ = nullptr;
			return json::Value::object();
		}
		auto it = wins_.find(canvas);
		if (it == wins_.end() || !it->second->hwnd || !IsWindow(it->second->hwnd))
			throw rpc::Error(rpc::CONFLICT, "no open preview for canvas " + canvas);
		HWND h = it->second->hwnd;
		if (action == "show-child")
			ShowWindow(h, SW_SHOWNOACTIVATE);
		else if (action == "setpos-child")
			SetWindowPos(h, nullptr, 0, 0, 0, 0, SWP_SHOWWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
		else if (action == "style-child")
			SetWindowLongPtrW(h, GWL_STYLE, GetWindowLongPtrW(h, GWL_STYLE) | WS_VISIBLE);
		else
			throw rpc::Error(rpc::INVALID_PARAMS, "action must be create, destroy, show-child, setpos-child or style-child");
		return win_json(it->second);
	});
}

void Previews::close_all()
{
	if (!ui_tid_)
		return;
	try {
		run_on_ui([this]() -> json::Value {
			for (auto &kv : wins_)
				if (kv.second->hwnd && IsWindow(kv.second->hwnd))
					SendMessageW(kv.second->hwnd, WM_CLOSE, 0, 0);
			if (test_parent_ && IsWindow((HWND)test_parent_))
				DestroyWindow((HWND)test_parent_);
			test_parent_ = nullptr;
			return json::Value();
		});
	} catch (...) {
	}
}
#endif
