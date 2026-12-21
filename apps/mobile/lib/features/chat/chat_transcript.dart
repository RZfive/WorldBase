import 'package:flutter/cupertino.dart';
import 'package:flutter/rendering.dart' show ScrollDirection;

import 'workbench_chrome.dart';

/// A null offset means "follow the answer". Stored with the draft instead
/// of one global scroll controller, so returning to a long chat is predictable.
class ReadingPosition {
  double? offset;
}

class ChatTranscript extends StatefulWidget {
  const ChatTranscript({
    super.key,
    required this.position,
    required this.itemCount,
    required this.itemBuilder,
    required this.lastUserMessage,
    this.onReachedEnd,
  });

  final ReadingPosition position;
  final int itemCount;
  final String? lastUserMessage;
  final VoidCallback? onReachedEnd;
  final IndexedWidgetBuilder itemBuilder;

  @override
  State<ChatTranscript> createState() => _ChatTranscriptState();
}

class _ChatTranscriptState extends State<ChatTranscript>
    with WidgetsBindingObserver {
  late final _scroll = ScrollController(
    initialScrollOffset: widget.position.offset ?? 0,
    keepScrollOffset: false,
  );
  bool _scheduled = false;
  bool _reading = false;
  bool _current = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _current = ModalRoute.isCurrentOf(context) != false;
    if (_current) _follow();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _follow();
      WidgetsBinding.instance.ensureVisualUpdate();
    }
  }

  @override
  void didUpdateWidget(ChatTranscript oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.lastUserMessage != oldWidget.lastUserMessage) {
      widget.position.offset = null;
      _reading = false;
    }
    _follow();
  }

  void _follow() {
    if (_scheduled || widget.position.offset != null || _reading) return;
    _scheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scheduled = false;
      if (!mounted ||
          !_scroll.hasClients ||
          _reading ||
          widget.position.offset != null) {
        return;
      }
      final position = _scroll.position;
      if (!position.hasContentDimensions) return;
      if (position.extentAfter > .5) {
        _scroll.jumpTo(position.maxScrollExtent);
      }
      // A lazy list may still be computing its real extent after a jump.
      // Only a visible tail can acknowledge a read, not a cached last row.
      final lifecycle = WidgetsBinding.instance.lifecycleState;
      if (position.extentAfter <= .5 &&
          widget.position.offset == null &&
          _current &&
          (lifecycle == null || lifecycle == AppLifecycleState.resumed)) {
        widget.onReachedEnd?.call();
      }
    });
  }

  bool _observe(ScrollNotification event) {
    if (event.depth != 0 || event.metrics.axis != Axis.vertical) return false;
    if (event is UserScrollNotification) {
      _reading = event.direction != ScrollDirection.idle;
    }
    if (event is ScrollUpdateNotification &&
        (_reading || event.dragDetails != null)) {
      final wasFollowing = widget.position.offset == null;
      widget.position.offset = event.metrics.extentAfter <= 18
          ? null
          : event.metrics.pixels.clamp(0, double.infinity);
      if (wasFollowing != (widget.position.offset == null)) setState(() {});
    }
    if (event is ScrollEndNotification) {
      _reading = false;
      _follow();
    }
    return false;
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Stack(
    children: [
      Positioned.fill(
        child: NotificationListener<ScrollMetricsNotification>(
          onNotification: (event) {
            if (event.depth == 0) _follow();
            return false;
          },
          child: NotificationListener<ScrollNotification>(
            onNotification: _observe,
            child: ListView.builder(
              controller: _scroll,
              keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
              padding: const EdgeInsets.only(top: 10, bottom: 12),
              itemCount: widget.itemCount,
              itemBuilder: widget.itemBuilder,
            ),
          ),
        ),
      ),
      if (widget.position.offset != null)
        Positioned(
          right: 14,
          bottom: 6,
          child: WorkbenchIcon(
            key: const ValueKey('jump-to-latest'),
            label: '回到最新消息',
            icon: CupertinoIcons.arrow_down,
            onTap: () {
              setState(() => widget.position.offset = null);
              _follow();
            },
          ),
        ),
    ],
  );
}
