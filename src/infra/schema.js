/** What every kind of document looks like: the values it starts with, what MongoDB itself refuses, and the indexes. */
const now = () => Date.now(), PHONE = '^([6-9][0-9]{9}|deleted-[0-9]+)$', OPEN = ['scheduled', 'placed', 'accepted', 'ready', 'picked'], BUSY = ['accepted', 'ready', 'picked'];
const applicant = { status: 'draft', reason: '', name: '', upi: '', upi_changed_at: null, lat: null, lng: null, stars: 0, reviews: 0, paper: '' };

export const START = {
  settings: () => ({ updated_at: now() }),
  staff: () => ({ active: true, must_change: false, last_login_at: null, totp_secret: '', totp_used: 0, created_at: now() }),
  users: () => ({ name: '', blocked: false, created_at: now(), notices_seen_at: now(), refused: 0, ordered: false, office_note: '', invited_by: null, invite_paid: false, wants_offers: true, wants_reminders: true }),
  addresses: () => ({ landmark: '', created_at: now() }),
  restaurants: () => ({ ...applicant, owner_name: '', about: '', image: '', cuisines: [], pure_veg: false, address: '', area: '', fssai: '', gstin: '', price_for_two: 300, prep_minutes: 20, min_order: 0, packing_fee: 0, open: false, paused_until: null, opens: 600, closes: 1380, commission_bps: 1800, sold: 0, off_days: [], missed: 0, rush_minutes: 0, rush_until: null, created_at: now() }),
  sections: () => ({ sort: 0 }),
  dishes: () => ({ about: '', image: '', options: [], available: true, star: false, sold: 0, sort: 0, back_at: null, deleted_at: null }),
  riders: () => ({ ...applicant, vehicle: 'Bike', plate: '', licence: '', online: false, seen_at: null, created_at: now() }),
  coupons: () => ({ restaurant_id: null, value: 0, max_discount: 0, min_order: 0, first_order: false, per_user: 0, usage_limit: 0, used: 0, ends_at: null, active: true }),
  payouts: () => ({ restaurant_id: null, rider_id: null, at: now() }),
  // items and events live inside their order: a bill and its history are always read and written together
  orders: () => ({ rider_id: null, status: 'placed', coupon_id: null, note: '', wallet: 0, cash_taken: 0, cancel_reason: '', cancelled_by: '', restaurant_payout: null, rider_payout: null, placed_at: now(), asked_at: now(), scheduled_for: null, accepted_at: null, ready_at: null, picked_at: null, delivered_at: null, cancelled_at: null, fault: '', upi_ref: '', upi_state: '', wrong_codes: 0, food_with: null, problem: '', office_note: '', declined: [], items: [], events: [] }),
  reviews: () => ({ rider_stars: null, text: '', reply: '', hidden: false, at: now() }),
  favorites: () => ({}),
  adjustments: () => ({ order_id: null, restaurant_id: null, rider_id: null, payout_id: null, at: now() }),
  wallet: () => ({ order_id: null, actor: '', at: now() }),
  issues: () => ({ text: '', photo: '', status: 'open', reply: '', refund: 0, closed_by: '', at: now(), closed_at: null }),
  notices: () => ({ person_id: null, text: '', order_id: null, actor: 'auto', topic: 'news', go: 'none', value: '', image: '', at: now() }),
  audit_log: () => ({ entity_id: '', summary: '', change: null, ip: '', at: now() }),
  gone: () => ({ at: now() }), errors: () => ({}), roles: () => ({ builtin: false, rights: [] }),
  chat: () => ({ seen: false, at: now() }), goals_paid: () => ({ at: now() }), nudges: () => ({ at: now() }),
  campaigns: () => ({ text: '', go: 'none', value: '', image: '', sent_at: null, reached: 0, stopped: false, created_at: now() }),
  device_signals: () => ({ risk: 0, flags: [], shared_accounts: 1, at: now(), ttl_at: new Date() }),
};
/** These get a number of their own, 1, 2, 3. The others bring their id. */
export const NUMBERED = new Set(['staff', 'users', 'addresses', 'restaurants', 'sections', 'dishes', 'riders', 'coupons', 'payouts', 'orders', 'adjustments', 'wallet', 'issues', 'notices', 'audit_log', 'chat', 'campaigns']);
/** Money and history can never be deleted, not by a bug and not by a wrong command. */
export const KEPT = new Set(['orders', 'payouts', 'adjustments', 'wallet', 'audit_log', 'restaurants', 'riders', 'users']);
/** What was written down once is corrected with a new line. */
export const FROZEN = new Set(['payouts', 'wallet', 'audit_log']);

const int = { bsonType: ['int', 'long', 'double'], multipleOf: 1 }, str = { bsonType: 'string' }, maybe = { bsonType: ['int', 'long', 'double', 'null'] }, one = (...v) => ({ enum: v });
const rule = (required, properties, more) => ({ $and: [{ $jsonSchema: { required, properties } }, ...(more ?? [])] });
const side = [{ $or: [{ restaurant_id: null, rider_id: { $type: 'number' } }, { rider_id: null, restaurant_id: { $type: 'number' } }] }];
export const RULES = {
  users: rule(['phone', 'name'], { phone: { bsonType: 'string', pattern: PHONE } }),
  staff: rule(['name', 'email', 'password_hash', 'role'], { email: str, role: str }),
  restaurants: rule(['phone', 'status'], { phone: { bsonType: 'string', pattern: PHONE }, status: one('draft', 'pending', 'live', 'rejected', 'paused'), commission_bps: { ...int, minimum: 0, maximum: 5000 }, rush_minutes: { ...int, minimum: 0, maximum: 60 } }, [{ $or: [{ status: { $nin: ['pending', 'live'] } }, { lat: { $type: 'number' }, lng: { $type: 'number' }, name: { $gt: '' } }] }]),
  riders: rule(['phone', 'status'], { phone: { bsonType: 'string', pattern: PHONE }, status: one('draft', 'pending', 'live', 'rejected', 'paused') }),
  dishes: rule(['restaurant_id', 'section_id', 'name', 'diet', 'price'], { diet: one('veg', 'egg', 'nonveg'), price: { ...int, minimum: 1 } }),
  coupons: rule(['code', 'title', 'type'], { type: one('flat', 'percent', 'delivery'), value: int, used: int }, [{ $or: [{ type: 'delivery' }, { value: { $gt: 0 } }] }]),
  orders: rule(['user_id', 'restaurant_id', 'idem_key', 'status', 'address', 'bill', 'total', 'payment', 'code', 'metres', 'prep_minutes', 'eta_at', 'commission', 'commission_gst', 'restaurant_due', 'rider_pay', 'items'], { user_id: int, restaurant_id: int, rider_id: maybe, status: one(...OPEN, 'delivered', 'cancelled'), payment: one('cash', 'upi_on_delivery'), fault: one('', 'customer', 'restaurant', 'rider', 'platform'), upi_state: one('', 'open', 'found', 'missing'), total: int, wallet: int, commission: int, commission_gst: int, restaurant_due: int, rider_pay: int, cash_taken: int, items: { bsonType: 'array', minItems: 1 } }),
  payouts: rule(['amount', 'orders', 'reference', 'paid_by'], { amount: int, orders: int }, side),
  adjustments: rule(['amount', 'reason', 'actor'], { amount: int }, [{ amount: { $ne: 0 } }, ...side]),
  wallet: rule(['user_id', 'amount', 'kind', 'reason'], { user_id: int, amount: int, kind: one('use', 'back', 'refund', 'gift', 'closed') }, [{ amount: { $ne: 0 } }]),
  reviews: rule(['restaurant_id', 'user_id', 'stars'], { stars: { ...int, minimum: 1, maximum: 5 } }),
  issues: rule(['order_id', 'user_id', 'kind'], { status: one('open', 'closed'), refund: int }),
  notices: rule(['kind', 'title'], { kind: one('customer', 'partner', 'rider'), topic: one('order', 'wallet', 'help', 'offer', 'reminder', 'news'), value: { bsonType: 'string', maxLength: 60 } }),
  chat: rule(['room', 'kind', 'person_id', 'text'], { room: { bsonType: 'string', pattern: '^(order:[0-9]+|help:(customer|partner|rider):[0-9]+)$' }, kind: one('customer', 'partner', 'rider', 'staff'), text: { bsonType: 'string', minLength: 1, maxLength: 500 } }),
};
const num = { $type: 'number' };
export const INDEXES = {
  staff: [[{ email: 1 }, { unique: true }]],
  users: [[{ phone: 1 }, { unique: true }], [{ invite_code: 1 }, { unique: true, partialFilterExpression: { invite_code: { $type: 'string' } } }], [{ invited_by: 1 }], [{ created_at: 1 }]],
  addresses: [[{ user_id: 1 }]],
  restaurants: [[{ phone: 1 }, { unique: true }], [{ status: 1, lat: 1, lng: 1 }]],
  sections: [[{ restaurant_id: 1, name: 1 }, { unique: true }]],
  dishes: [[{ restaurant_id: 1, deleted_at: 1, section_id: 1, sort: 1 }], [{ section_id: 1 }], [{ back_at: 1 }, { partialFilterExpression: { back_at: num } }]],
  riders: [[{ phone: 1 }, { unique: true }], [{ online: 1, lat: 1, lng: 1 }], [{ status: 1 }]],
  coupons: [[{ restaurant_id: 1, code: 1 }, { unique: true }], [{ code: 1 }]],
  payouts: [[{ restaurant_id: 1, _id: -1 }], [{ rider_id: 1, _id: -1 }]],
  orders: [
    [{ user_id: 1, idem_key: 1 }, { unique: true }], [{ user_id: 1, _id: -1 }], [{ restaurant_id: 1, _id: -1 }], [{ restaurant_id: 1, status: 1, placed_at: -1 }], [{ rider_id: 1, _id: -1 }], [{ status: 1, _id: 1 }], [{ placed_at: 1 }], [{ status: 1, delivered_at: 1 }],
    [{ restaurant_payout: 1, status: 1, restaurant_id: 1 }], [{ rider_payout: 1, status: 1, rider_id: 1 }], [{ upi_state: 1 }, { partialFilterExpression: { upi_state: 'open' } }], [{ coupon_id: 1 }, { partialFilterExpression: { coupon_id: num } }],
    [{ upi_ref: 1 }, { unique: true, partialFilterExpression: { upi_ref: { $gt: '' } } }],
    // a rider carries one order at a time, whatever the app does
    [{ rider_id: 1 }, { name: 'one_per_rider', unique: true, partialFilterExpression: { rider_id: num, status: { $in: BUSY } } }],
  ],
  reviews: [[{ restaurant_id: 1, at: -1 }], [{ user_id: 1, at: -1 }], [{ at: -1 }]],
  favorites: [[{ user_id: 1 }], [{ restaurant_id: 1 }]],
  adjustments: [[{ restaurant_id: 1, payout_id: 1 }], [{ rider_id: 1, payout_id: 1 }], [{ order_id: 1 }], [{ at: 1 }]],
  wallet: [[{ user_id: 1, _id: -1 }], [{ order_id: 1 }], [{ at: 1 }]],
  issues: [[{ order_id: 1 }, { unique: true }], [{ status: 1, _id: 1 }], [{ user_id: 1 }]],
  notices: [[{ kind: 1, person_id: 1, _id: -1 }], [{ order_id: 1 }]],
  audit_log: [[{ at: -1 }]],
  errors: [[{ last_at: -1 }]],
  chat: [[{ room: 1, _id: -1 }], [{ kind: 1, person_id: 1 }], [{ seen: 1, kind: 1 }]],
  goals_paid: [[{ rider_id: 1, day: 1 }]],
  nudges: [[{ user_id: 1, at: -1 }]],
  campaigns: [[{ sent_at: 1, stopped: 1, send_at: 1 }]],
  device_signals: [[{ device_id: 1 }], [{ risk: -1, at: -1 }], [{ person_key: 1 }], [{ ttl_at: 1 }, { expireAfterSeconds: 90 * 86400 }]],
};
