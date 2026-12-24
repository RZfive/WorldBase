#import <AppKit/AppKit.h>
#include <node_api.h>
#include <string.h>

// Use the public NSGlassEffectView properties by name so that older Xcode SDKs
// can still build a binary that uses Liquid Glass on macOS 26 and later.
@protocol WBGlassMaterial
@property CGFloat cornerRadius;
@property NSInteger style;
@end

// Keep the renderer radii in DesktopPanel.vue aligned with these two surfaces.
static const CGFloat WBPanelRadius = 24;
static const CGFloat WBComposerRadius = 19;

@interface WBPanelGlass : NSView
@property (strong) NSView *surface;
@property (strong) NSView *composer;
@end

@implementation WBPanelGlass
// Chromium owns text input, IME, focus and all hit testing.
- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

static NSView *hostView(napi_env env, napi_value value) {
  void *bytes = NULL;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &bytes, &length) != napi_ok || length != sizeof(void *)) return nil;
  void *pointer;
  memcpy(&pointer, bytes, sizeof(pointer));
  // BrowserWindow.getNativeWindowHandle() returns NSView* on macOS.
  NSView *view = (__bridge NSView *)pointer;
  return view.window.contentView;
}

static napi_value install(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1;
    napi_value argv[1], result;
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    Class glassClass = NSClassFromString(@"NSGlassEffectView");
    NSView *host = argc == 1 && glassClass && NSThread.isMainThread ? hostView(env, argv[0]) : nil;
    if (host) {
      WBPanelGlass *backdrop = [[WBPanelGlass alloc] initWithFrame:host.bounds];
      backdrop.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      NSView<WBGlassMaterial> *surface = [[glassClass alloc] initWithFrame:backdrop.bounds];
      surface.cornerRadius = WBPanelRadius;
      surface.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      [backdrop addSubview:surface];
      backdrop.surface = surface;
      NSView<WBGlassMaterial> *composer = [[glassClass alloc] initWithFrame:NSZeroRect];
      composer.cornerRadius = WBComposerRadius;
      composer.style = 1; // NSGlassEffectViewStyleClear; keep the AppKit composer translucent.
      composer.hidden = YES;
      composer.autoresizingMask = NSViewMaxXMargin | NSViewMaxYMargin;
      [backdrop addSubview:composer];
      backdrop.composer = composer;
      [host addSubview:backdrop positioned:NSWindowBelow relativeTo:nil];
    }
    napi_get_boolean(env, host != nil, &result);
    return result;
  }
}

static napi_value layout(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 5;
    napi_value argv[5], result;
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    NSView *host = argc == 5 && NSThread.isMainThread ? hostView(env, argv[0]) : nil;
    if (host) {
      double rect[4];
      for (size_t i = 0; i < 4; i++) {
        if (napi_get_value_double(env, argv[i + 1], &rect[i]) != napi_ok) return NULL;
      }
      for (NSView *view in host.subviews) {
        if (![view isKindOfClass:WBPanelGlass.class]) continue;
        NSView *composer = ((WBPanelGlass *)view).composer;
        composer.frame = NSMakeRect(rect[0], rect[1], rect[2], rect[3]);
        composer.hidden = NO;
        break;
      }
    }
    napi_get_undefined(env, &result);
    return result;
  }
}

NAPI_MODULE_INIT() {
  napi_property_descriptor descriptors[] = {
    { .utf8name = "install", .method = install },
    { .utf8name = "layout", .method = layout },
  };
  napi_define_properties(env, exports, sizeof(descriptors) / sizeof(descriptors[0]), descriptors);
  return exports;
}
