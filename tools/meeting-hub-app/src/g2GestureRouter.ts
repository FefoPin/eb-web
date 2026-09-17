export type G2Gesture = 'press' | 'double_press' | 'swipe_up' | 'swipe_down' | 'hold_start'

export type EventIds = {
  click: number
  doublePress: number
  swipeUp: number
  swipeDown: number
  /** LONG_PRESS_EVENT — Even App 2.2.9 and later. Absent on older hosts. */
  longPress?: number
  /** LONG_PRESS_RELEASE_EVENT — the gesture the user actually completed. */
  longPressRelease?: number
}

export type GestureCooldowns = {
  pressMs: number
  pressDuplicateMs: number
  doubleDuplicateMs: number
  sameDirectionSwipeMs: number
  directionChangeSwipeMs: number
  postPressSwipeMs: number
  postRenderSwipeMs: number
}

export const DEFAULT_GESTURE_COOLDOWNS: GestureCooldowns = Object.freeze({
  pressMs: 220,
  pressDuplicateMs: 100,
  doubleDuplicateMs: 180,
  sameDirectionSwipeMs: 320,
  directionChangeSwipeMs: 70,
  postPressSwipeMs: 110,
  postRenderSwipeMs: 80,
})

type InputEnvelope = { eventType?: unknown; [key: string]: unknown }
type HubEvent = {
  jsonData?: InputEnvelope | null
  sysEvent?: InputEnvelope | null
  textEvent?: InputEnvelope | null
  listEvent?: InputEnvelope | null
  audioEvent?: unknown
  [key: string]: unknown
}

function envelopesOf(event: HubEvent): InputEnvelope[] {
  return [event.jsonData, event.sysEvent, event.textEvent, event.listEvent]
    .filter((value): value is InputEnvelope => value !== null && typeof value === 'object')
}

function explicitTypes(event: HubEvent): unknown[] {
  return envelopesOf(event)
    .filter((envelope) => Object.prototype.hasOwnProperty.call(envelope, 'eventType'))
    .map((envelope) => envelope.eventType)
}

/**
 * Decode SDK input without turning an absent top-level event, audio callback, or
 * unknown lifecycle payload into a press. CLICK_EVENT is zero and may therefore
 * be omitted by serialization, but only inside a real supported input envelope.
 */
export function decodeG2Gesture(event: unknown, ids: EventIds): G2Gesture | null {
  if (!event || typeof event !== 'object') return null
  const hubEvent = event as HubEvent
  const envelopes = envelopesOf(hubEvent)
  if (!envelopes.length) return null

  const types = explicitTypes(hubEvent)
  if (types.some((value) => value === ids.doublePress)) return 'double_press'
  if (types.some((value) => value === ids.swipeUp)) return 'swipe_up'
  if (types.some((value) => value === ids.swipeDown)) return 'swipe_down'
  if (types.some((value) => value === ids.click)) return 'press'
  // Even App 2.2.9 reports a sustained press as LONG_PRESS then
  // LONG_PRESS_RELEASE instead of CLICK. Before this, holding the touchbar a
  // fraction too long produced an unrecognised explicit type and the button
  // did nothing at all. The completed gesture is the release.
  if (ids.longPressRelease != null && types.some((value) => value === ids.longPressRelease)) return 'press'
  if (ids.longPress != null && types.some((value) => value === ids.longPress)) return 'hold_start'

  // An explicit, unrecognised type is never a click fallback. Audio-bearing
  // callbacks are also excluded even if firmware attaches an empty sysEvent.
  if (types.length || hubEvent.audioEvent != null) return null

  // Official templates treat a missing type as CLICK_EVENT because zero is
  // omitted. Restrict that rule to input envelopes and reject envelopes that
  // clearly carry non-input lifecycle/device data without a type.
  const nonInputKeys = new Set([
    'status', 'batteryLevel', 'isWearing', 'audioPcm', 'deviceInfo',
    'lifecycle', 'foreground', 'background', 'connected', 'disconnected',
    // A contextual-menu selection arrives as { itemID } with no eventType.
    // Without this it matched the "zero was omitted, so it is a CLICK" rule and
    // fired a press on the underlying screen as well as the menu action —
    // Finish would have opened the confirmation and then confirmed it.
    'itemID', 'itemId', 'menuItemClickEvent', 'Item_ID',
  ])
  const isPlausibleClickEnvelope = envelopes.some((envelope) =>
    !Object.keys(envelope).some((key) => nonInputKeys.has(key)),
  )
  return isPlausibleClickEnvelope ? 'press' : null
}

export type GestureDecision = {
  gesture: G2Gesture
  accepted: boolean
  reason: 'accepted' | 'duplicate' | 'cooldown' | 'post_press' | 'post_render' | 'hold'
}

export class G2GestureRouter {
  private lastPressAt = Number.NEGATIVE_INFINITY
  private lastPressKind: 'press' | 'double_press' | null = null
  private lastSwipeAt = Number.NEGATIVE_INFINITY
  private lastSwipe: 'swipe_up' | 'swipe_down' | null = null
  private lastRenderAt = Number.NEGATIVE_INFINITY
  private firstRenderSeen = false
  private bypassNextSwipe = false

  constructor(
    private readonly ids: EventIds,
    private readonly cooldowns: GestureCooldowns = DEFAULT_GESTURE_COOLDOWNS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  decode(event: unknown): G2Gesture | null {
    return decodeG2Gesture(event, this.ids)
  }

  consume(event: unknown): GestureDecision | null {
    const gesture = this.decode(event)
    return gesture ? this.consumeGesture(gesture) : null
  }

  consumeGesture(gesture: G2Gesture): GestureDecision {
    const at = this.now()
    // The start of a hold is reported so the UI can acknowledge it, but the
    // action belongs to the release. It must not disturb press or swipe timing.
    if (gesture === 'hold_start') return { gesture, accepted: false, reason: 'hold' }
    if (gesture === 'press' || gesture === 'double_press') {
      const elapsed = at - this.lastPressAt
      const duplicateWindow = gesture === 'press'
        ? this.cooldowns.pressDuplicateMs
        : this.cooldowns.doubleDuplicateMs
      if (this.lastPressKind === gesture && elapsed < duplicateWindow) {
        return { gesture, accepted: false, reason: 'duplicate' }
      }
      // Some firmware envelopes emit CLICK immediately before DOUBLE_CLICK.
      // The double must still reach Back/Cancel; otherwise the first click can
      // open a submenu and leave the user trapped there.
      if (this.lastPressKind !== null && this.lastPressKind !== 'press' && gesture !== 'double_press' && elapsed < this.cooldowns.pressMs) {
        return { gesture, accepted: false, reason: 'cooldown' }
      }
      this.lastPressAt = at
      this.lastPressKind = gesture
      return { gesture, accepted: true, reason: 'accepted' }
    }

    if (this.bypassNextSwipe) {
      this.bypassNextSwipe = false
      this.lastSwipeAt = at
      this.lastSwipe = gesture
      return { gesture, accepted: true, reason: 'accepted' }
    }
    if (at - this.lastPressAt < this.cooldowns.postPressSwipeMs) {
      return { gesture, accepted: false, reason: 'post_press' }
    }
    if (at - this.lastRenderAt < this.cooldowns.postRenderSwipeMs) {
      return { gesture, accepted: false, reason: 'post_render' }
    }
    const threshold = gesture === this.lastSwipe
      ? this.cooldowns.sameDirectionSwipeMs
      : this.cooldowns.directionChangeSwipeMs
    if (at - this.lastSwipeAt < threshold) {
      return { gesture, accepted: false, reason: 'cooldown' }
    }
    this.lastSwipeAt = at
    this.lastSwipe = gesture
    return { gesture, accepted: true, reason: 'accepted' }
  }

  notifyTextRender(): void {
    const isFirstRender = !this.firstRenderSeen
    this.firstRenderSeen = true
    this.lastRenderAt = this.now()
    // The first frame is app boot, not a gesture-driven redraw. Let the first
    // deliberate hardware/simulator swipe through so launch never feels stuck.
    if (isFirstRender) this.bypassNextSwipe = true
  }

  armImmediateSwipe(): void {
    this.bypassNextSwipe = true
  }

  /**
   * Drop only the post-render window. A frame the app painted on its own clock
   * — the meeting timer, a voice-capture progress state — must never swallow
   * the user's next swipe, which is their only way out of an active capture.
   * Duplicate and same-direction burst suppression deliberately stay in force,
   * so this is not `armImmediateSwipe`.
   */
  clearRenderCooldown(): void {
    this.lastRenderAt = Number.NEGATIVE_INFINITY
  }

  reset(): void {
    this.lastPressAt = Number.NEGATIVE_INFINITY
    this.lastPressKind = null
    this.lastSwipeAt = Number.NEGATIVE_INFINITY
    this.lastSwipe = null
    this.lastRenderAt = Number.NEGATIVE_INFINITY
    this.firstRenderSeen = false
    this.bypassNextSwipe = false
  }
}
