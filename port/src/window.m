/* window.m — NSWindow + CALayer presentation for the port (P3 v1).
 *
 * The engine renders into an ANGLE pbuffer (see egl_shim.c); eglSwapBuffers
 * hands us a top-down RGBA byte buffer (ownership transferred).  This file
 * keeps only the latest published frame, and a main-run-loop timer turns it
 * into a CGImage and points the content view's layer at it.  v1 is a CPU
 * readback + layer upload; zero-copy presentation (IOSurface) is future work.
 *
 * Compiled without ARC: everything lives for the process lifetime on purpose.
 */
#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/QuartzCore.h>

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "pb.h"

static int g_buf_w = 1920, g_buf_h = 1080;
static int g_ready = 0;
static NSWindow *g_win = nil;
static NSView *g_view = nil;

/* latest published frame (owned), replaced under lock */
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static uint8_t *g_frame = NULL;
static int g_fw = 0, g_fh = 0;

int pb_win_w(void) { return g_buf_w; }
int pb_win_h(void) { return g_buf_h; }
int pb_window_ready(void) { return g_ready; }

/* takes ownership of rgba */
void pb_window_publish(uint8_t *rgba, int w, int h)
{
    if (!g_ready) { free(rgba); return; }
    pthread_mutex_lock(&g_lock);
    free(g_frame);
    g_frame = rgba;
    g_fw = w;
    g_fh = h;
    pthread_mutex_unlock(&g_lock);
}

static void frame_release(void *info, const void *data, size_t size)
{
    (void)info; (void)size;
    free((void *)data);
}

/* main thread, ~60 Hz */
static void present_tick(void)
{
    uint8_t *b;
    int w, h;
    pthread_mutex_lock(&g_lock);
    b = g_frame; w = g_fw; h = g_fh;
    g_frame = NULL;
    pthread_mutex_unlock(&g_lock);
    if (!b) return;

    CGDataProviderRef dp = CGDataProviderCreateWithData(NULL, b, (size_t)w * h * 4,
                                                        frame_release);
    if (!dp) { free(b); return; }
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGImageRef img = CGImageCreate((size_t)w, (size_t)h, 8, 32, (size_t)w * 4, cs,
                                   (CGBitmapInfo)kCGImageAlphaNoneSkipLast, dp, NULL, false,
                                   kCGRenderingIntentDefault);
    CGColorSpaceRelease(cs);
    CGDataProviderRelease(dp);        /* CGImage retains its own reference */
    if (!img) { free(b); return; }
    g_view.layer.contents = (id)img;
    CGImageRelease(img);
    /* Advance staged input only when a guest frame has arrived. */
    pb_input_capture_present();
}

/* AppKit input and cursor state are owned by the main thread. */
static int g_cursor_captured;
static int g_menu_mouse_down;
static uint8_t g_keys_down[128 / 8];

static void end_input_capture(void)
{
    pb_input_release_all();
    g_menu_mouse_down = 0;
    memset(g_keys_down, 0, sizeof g_keys_down);
    if (!g_cursor_captured) return;
    pb_log("[input] mouse released: cursor restored\n");
    CGAssociateMouseAndMouseCursorPosition(true);
    [NSCursor unhide];
    g_win.acceptsMouseMovedEvents = NO;
    g_cursor_captured = 0;
}

static void toggle_input_capture(void)
{
    if (g_cursor_captured) {
        end_input_capture();
        return;
    }
    if (CGAssociateMouseAndMouseCursorPosition(false) != kCGErrorSuccess) {
        pb_log("[input] could not capture the mouse\n");
        return;
    }
    pb_input_capture_start();
    pb_log("[input] mouse captured: hold right button to aim, left click to fire, "
           "WASD or arrows to move, Esc releases\n");
    g_menu_mouse_down = 0;
    memset(g_keys_down, 0, sizeof g_keys_down);
    g_win.acceptsMouseMovedEvents = YES;
    /* Disassociating the cursor can transiently resign key status while the
       frozen cursor still sits over another window. The capture owns the mouse,
       so re-assert key status instead of immediately losing all input. */
    [g_win makeKeyAndOrderFront:nil];
    [NSCursor hide];
    g_cursor_captured = 1;
}

@interface PBWinDelegate : NSObject <NSWindowDelegate, NSApplicationDelegate>
@end

@implementation PBWinDelegate
- (void)windowWillClose:(NSNotification *)note
{
    (void)note;
    end_input_capture();
    [NSApplication.sharedApplication terminate:nil];
}
- (void)windowDidResignKey:(NSNotification *)note
{
    (void)note;
    /* While the mouse capture is active and the app is still active, a key
       resign is the transient effect of disassociating the cursor (the frozen
       cursor may sit over another window). Re-assert key status; only a genuine
       deactivation ends the capture. */
    if (g_cursor_captured && NSApp.active) {
        [g_win makeKeyAndOrderFront:nil];
        return;
    }
    end_input_capture();
}
- (void)applicationDidResignActive:(NSNotification *)note
{
    (void)note;
    end_input_capture();
}
- (void)applicationWillTerminate:(NSNotification *)note
{
    (void)note;
    end_input_capture();
}
@end

static PBWinDelegate *g_delegate = nil;
static id g_event_monitor = nil;

/* macOS virtual keycodes (Events.h kVK_*) -> Android keycodes (KeyEvent.java
 * AKEYCODE_*).  Unlisted keycodes return 0 = KEYCODE_UNKNOWN and are ignored.
 * Every entry from the original menu-sized map is kept exactly as it was.
 * Note that Mac function-key *positions* are not numerically ordered and that
 * keypad keys occupy the same numeric range (e.g. 96 = F5, 82 = keypad 0). */
static int mac_key_to_android(unsigned short kc)
{
    static const int map[128] = {
        /* letters (macOS Z/X keycodes are swapped relative to layout order) */
        [0] = 29, [1] = 47, [2] = 32, [3] = 34, [4] = 36, [5] = 35,
        [6] = 54, [7] = 52, [8] = 31, [9] = 50, [11] = 30,
        [12] = 45, [13] = 51, [14] = 33, [15] = 46, [16] = 53, [17] = 48,
        [31] = 43, [32] = 49, [34] = 37, [35] = 44, [37] = 40,
        [38] = 38, [40] = 39, [45] = 42, [46] = 41,

        /* digits */
        [18] = 8, [19] = 9, [20] = 10, [21] = 11, [22] = 13,
        [23] = 12, [25] = 16, [26] = 14, [28] = 15, [29] = 7,

        /* punctuation */
        [24] = 70,  /* =  -> EQUALS        */
        [27] = 69,  /* -  -> MINUS         */
        [30] = 72,  /* ]  -> RIGHT_BRACKET */
        [33] = 71,  /* [  -> LEFT_BRACKET  */
        [39] = 75,  /* '  -> APOSTROPHE    */
        [41] = 74,  /* ;  -> SEMICOLON     */
        [42] = 73,  /* \  -> BACKSLASH     */
        [43] = 55,  /* ,  -> COMMA         */
        [44] = 76,  /* /  -> SLASH         */
        [47] = 56,  /* .  -> PERIOD        */
        [50] = 68,  /* `  -> GRAVE         */

        /* whitespace / editing / navigation */
        [36] = 66,   /* Return        -> ENTER       */
        [48] = 61,   /* Tab           -> TAB         */
        [49] = 62,   /* Space         -> SPACE       */
        [51] = 67,   /* Delete        -> DEL         */
        [53] = 4,    /* Escape        -> BACK        */
        [115] = 122, /* Home          -> MOVE_HOME  */
        [119] = 123, /* End           -> MOVE_END   */
        [116] = 92,  /* PageUp        -> PAGE_UP    */
        [121] = 93,  /* PageDown      -> PAGE_DOWN  */
        [117] = 112, /* ForwardDelete -> FORWARD_DEL */

        /* modifiers, left vs right preserved */
        [55] = 117, [54] = 118, /* Command  L/R -> META  L/R */
        [56] = 59,  [60] = 60,  /* Shift    L/R -> SHIFT L/R */
        [58] = 57,  [61] = 58,  /* Option   L/R -> ALT   L/R */
        [59] = 113, [62] = 114, /* Control  L/R -> CTRL  L/R */
        [57] = 115, /* Caps Lock -> CAPS_LOCK */
        [63] = 119, /* Fn        -> FUNCTION  */

        /* function keys (positions, not F-numbers) */
        [122] = 131, [120] = 132, [99] = 133, [118] = 134,
        [96] = 135, [97] = 136, [98] = 137, [100] = 138,
        [101] = 139, [109] = 140, [103] = 141, [111] = 142,

        /* keypad */
        [82] = 144, [83] = 145, [84] = 146, [85] = 147, [86] = 148,
        [87] = 149, [88] = 150, [89] = 151, [91] = 152, [92] = 153,
        [75] = 154, /* keypad / */ [67] = 155, /* * */ [78] = 156, /* - */
        [69] = 157, /* keypad + */ [65] = 158, /* . */ [81] = 161, /* = */
        [76] = 160, /* keypad Enter */

        /* directional pad (unchanged) */
        [123] = 21,  /* Left  -> DPAD_LEFT  */
        [124] = 22,  /* Right -> DPAD_RIGHT */
        [125] = 20,  /* Down  -> DPAD_DOWN  */
        [126] = 19,  /* Up    -> DPAD_UP    */
    };
    return kc < 128 ? map[kc] : 0;
}

/* PB_INPUT_TRACE=1 logs each event we forward to the engine (off by default).
 * This is only a verification aid; it does not change the forwarded data. */
static int input_trace_enabled(void)
{
    static int cached = -1;
    if (cached < 0) cached = getenv("PB_INPUT_TRACE") ? 1 : 0;
    return cached;
}

/* Map a point in the content view to engine-surface pixels.  The layer uses
 * kCAGravityResizeAspect, so letterbox the same way. */
static int view_to_surface(NSPoint p, double *ox, double *oy)
{
    if (!g_view) return 0;
    NSRect b = g_view.bounds;
    double vw = b.size.width, vh = b.size.height;
    double bw = pb_win_w(), bh = pb_win_h();
    if (vw <= 0 || vh <= 0 || bw <= 0 || bh <= 0) return 0;
    double scale = MIN(vw / bw, vh / bh);
    double dw = bw * scale, dh = bh * scale;
    double mx = (vw - dw) * 0.5, my = (vh - dh) * 0.5;
    double gx = (p.x - mx) / dw * bw;
    double gy = (1.0 - (p.y - my) / dh) * bh;   /* NSView is bottom-up */
    if (gx < 0 || gy < 0 || gx > bw || gy > bh) return 0;
    *ox = gx; *oy = gy;
    return 1;
}

static void install_input_monitor(void)
{
    if (getenv("PB_NO_HOST_INPUT")) return;   /* scripted-test mode */
    const NSEventModifierFlags shortcuts = NSEventModifierFlagCommand |
        NSEventModifierFlagControl | NSEventModifierFlagOption;
    NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp |
                       NSEventMaskLeftMouseDragged |
                       NSEventMaskRightMouseDown | NSEventMaskRightMouseUp | NSEventMaskRightMouseDragged |
                       NSEventMaskMouseMoved |
                       NSEventMaskKeyDown | NSEventMaskKeyUp | NSEventMaskFlagsChanged;
    g_event_monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                            handler:^NSEvent *(NSEvent *ev) {
        if (!g_win || !g_view || ev.window != g_win) return ev;
        if (ev.type == NSEventTypeFlagsChanged) {
            if (g_cursor_captured && (ev.modifierFlags & shortcuts)) pb_input_capture_release_keys();
            return ev;
        }
        if (ev.type == NSEventTypeKeyDown || ev.type == NSEventTypeKeyUp) {
            int down = ev.type == NSEventTypeKeyDown;
            int code = mac_key_to_android(ev.keyCode);
            if (!code) return ev;   /* also guards the keycode-indexed bitmap */
            if (ev.keyCode == 100 && !(ev.modifierFlags & NSEventModifierFlagCommand)) { /* F8 */
                if (down && !ev.isARepeat) toggle_input_capture();
                return nil;
            }
            if (g_cursor_captured) {
                if (code == 4) {
                    if (down && !ev.isARepeat) end_input_capture();
                    return nil;
                }
                if (ev.modifierFlags & shortcuts) {
                    pb_input_capture_release_keys();
                } else if (pb_input_capture_key(down, code)) {
                    if (input_trace_enabled())
                        pb_log("[input-trace] capture key action=%d macKC=%u android=%d\n",
                               down ? 0 : 1, (unsigned)ev.keyCode, code);
                    return nil;
                }
            }
            if (down) {
                /* Cmd combos (Cmd+Q) belong to the menu: let Cocoa handle them
                 * and don't also deliver the bare letter to the game. */
                if (ev.modifierFlags & NSEventModifierFlagCommand) return ev;
                /* Auto-repeat would arrive as a stream of fresh ACTION_DOWNs. */
                if (ev.isARepeat) return ev;
                g_keys_down[ev.keyCode / 8] |= (uint8_t)(1u << (ev.keyCode % 8));
            } else {
                /* Only send UP for a DOWN we actually forwarded. */
                uint8_t bit = (uint8_t)(1u << (ev.keyCode % 8));
                if (!(g_keys_down[ev.keyCode / 8] & bit)) return ev;
                g_keys_down[ev.keyCode / 8] &= (uint8_t)~bit;
            }
            if (input_trace_enabled())
                pb_log("[input-trace] key action=%d macKC=%u android=%d\n",
                       down ? 0 : 1, (unsigned)ev.keyCode, code);
            pb_input_key(down ? 0 : 1, code);
            return ev;
        }
        if (g_cursor_captured) {
            switch (ev.type) {
                case NSEventTypeLeftMouseDown: case NSEventTypeLeftMouseUp:
                    pb_input_capture_fire(ev.type == NSEventTypeLeftMouseDown);
                    break;
                case NSEventTypeRightMouseDown: case NSEventTypeRightMouseUp:
                    pb_input_capture_aim_button(ev.type == NSEventTypeRightMouseDown);
                    break;
                case NSEventTypeMouseMoved:
                case NSEventTypeLeftMouseDragged: case NSEventTypeRightMouseDragged:
                    pb_input_capture_aim(ev.deltaX, ev.deltaY);
                    break;
                default: break;
            }
            if (input_trace_enabled())
                pb_log("[input-trace] capture mouse type=%lu dx=%g dy=%g\n",
                       (unsigned long)ev.type, (double)ev.deltaX, (double)ev.deltaY);
            return nil;
        }
        if (ev.type != NSEventTypeLeftMouseDown && ev.type != NSEventTypeLeftMouseUp &&
            ev.type != NSEventTypeLeftMouseDragged) return ev;
        NSPoint p = [g_view convertPoint:ev.locationInWindow fromView:nil];
        double x, y;
        if (!view_to_surface(p, &x, &y)) {
            if (ev.type == NSEventTypeLeftMouseUp && g_menu_mouse_down) {
                pb_input_release_all();
                g_menu_mouse_down = 0;
            }
            return ev;
        }
        int forwarded = 0;
        switch (ev.type) {
            case NSEventTypeLeftMouseDown:
                g_menu_mouse_down = 1;
                pb_input_motion(0, (float)x, (float)y); forwarded = 1; break;
            case NSEventTypeLeftMouseUp:
                if (!g_menu_mouse_down) break;
                g_menu_mouse_down = 0;
                pb_input_motion(1, (float)x, (float)y); forwarded = 1; break;
            case NSEventTypeLeftMouseDragged:
                if (!g_menu_mouse_down) break;
                pb_input_motion(2, (float)x, (float)y); forwarded = 1; break;
            default: break;
        }
        /* No scroll-wheel forwarding: the existing API has no scroll/axis
         * field, only a single MotionEvent action plus x/y. */
        if (input_trace_enabled())
            pb_log("[input-trace] mouse type=%lu x=%.0f y=%.0f forwarded=%d\n",
                   (unsigned long)ev.type, x, y, forwarded);
        return ev;
    }];
}

void pb_window_create(int w, int h, const char *title)
{
    @autoreleasepool {
        g_buf_w = w;
        g_buf_h = h;

        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];

        /* minimal menu so Cmd+Q quits */
        NSMenu *menubar = [[NSMenu alloc] init];
        NSMenuItem *app_item = [[NSMenuItem alloc] init];
        [menubar addItem:app_item];
        NSMenu *app_menu = [[NSMenu alloc] init];
        [app_menu addItemWithTitle:@"Quit" action:@selector(terminate:) keyEquivalent:@"q"];
        [app_item setSubmenu:app_menu];
        [app setMainMenu:menubar];

        /* show the engine buffer in whatever size fits the screen */
        NSScreen *scr = [NSScreen mainScreen];
        NSRect avail = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1280, 720);
        CGFloat cw = MIN((CGFloat)w, avail.size.width - 20);
        CGFloat ch = MIN((CGFloat)h, avail.size.height - 60);
        if (cw < 320) cw = 320;
        if (ch < 180) ch = 180;

        NSRect frame = NSMakeRect(avail.origin.x + 20, avail.origin.y + 20, cw, ch);
        g_win = [[NSWindow alloc] initWithContentRect:frame
                                            styleMask:(NSWindowStyleMaskTitled |
                                                       NSWindowStyleMaskClosable |
                                                       NSWindowStyleMaskMiniaturizable |
                                                       NSWindowStyleMaskResizable)
                                              backing:NSBackingStoreBuffered
                                                defer:NO];
        g_win.title = [NSString stringWithUTF8String:(title ? title : "Payback 2")];
        g_win.releasedWhenClosed = NO;
        g_win.minSize = NSMakeSize(320, 180);

        g_delegate = [[PBWinDelegate alloc] init];
        g_win.delegate = g_delegate;
        app.delegate = g_delegate;

        NSView *cv = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, cw, ch)];
        cv.wantsLayer = YES;
        cv.layer.backgroundColor = [NSColor blackColor].CGColor;
        cv.layer.contentsGravity = kCAGravityResizeAspect;
        cv.layer.contentsScale = scr ? scr.backingScaleFactor : 1.0;
        g_view = cv;
        g_win.contentView = cv;

        [g_win center];
        [g_win makeKeyAndOrderFront:nil];
        [app activateIgnoringOtherApps:YES];

        g_ready = 1;
        install_input_monitor();

        NSTimer *timer = [NSTimer timerWithTimeInterval:(1.0 / 60.0)
                                                repeats:YES
                                                  block:^(NSTimer *t) {
                                                      (void)t;
                                                      present_tick();
                                                  }];
        [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];

        pb_log("[win] window %dx%d pt showing %dx%d buffer\n",
               (int)cw, (int)ch, w, h);
    }
}

void pb_window_run(void)
{
    const char *hold = getenv("PB_HOLD");
    if (hold) {
        double s = atof(hold);
        [NSTimer scheduledTimerWithTimeInterval:(s > 0 ? s : 2.0)
                                        repeats:NO
                                          block:^(NSTimer *t) {
                                              (void)t;
                                              [NSApplication.sharedApplication terminate:nil];
                                          }];
    }
    [NSApplication.sharedApplication run];
}
