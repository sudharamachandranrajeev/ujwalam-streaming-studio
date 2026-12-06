// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps a list's place when the store replaces its array (user 2026-12-06: "after adding or removing a scene it goes
// way up to the first scene and I need to scroll to the bottom"). A ListView whose model is a plain array resets to the
// top each time a new array is assigned; the store assigns a new one on every refresh. Bind the view's model to
// `items` (not to the store): on each new `source` this keeps the scroll position (clamped to the new length), and when
// a row with a new id appears it brings that row into view and says so (`added`). A change of `group` (another scene's
// layers, say) starts at the top again, as a different list should.
import QtQuick

QtObject {
    id: place
    required property ListView view
    property var source: []
    property string group: ""
    property var items: []
    signal added(string id)

    property string _group: ""
    function _take() {
        const next = Array.isArray(source) ? source : [];
        const before = new Set(items.map(x => x && x.id));
        // the same list again: same group, and some row is still there (all rows new = a fresh list, e.g. a project load)
        const sameList = group === _group && next.some(x => x && before.has(x.id));
        const y = view.contentY;
        _group = group;
        items = next;
        const at = sameList ? next.findIndex(x => x && !before.has(x.id)) : -1;
        Qt.callLater(function () {
            if (at >= 0 && at < view.count) { view.positionViewAtIndex(at, ListView.Contain); place.added(next[at].id); }
            else if (sameList) view.contentY = Math.max(view.originY, Math.min(y, view.originY + Math.max(0, view.contentHeight - view.height)));
            else view.positionViewAtBeginning();
        });
    }
    // once per turn of the event loop: a scene switch changes the group and the source together
    onSourceChanged: Qt.callLater(_take)
    onGroupChanged: Qt.callLater(_take)
    Component.onCompleted: _take()
}
