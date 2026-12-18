export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Headers a state-changing request from the browser needs (for requests not made with api()). */
export const REQUESTED_WITH = "meshhome";

export function writeHeaders(): Record<string, string> {
  const h: Record<string, string> = { "X-Requested-With": REQUESTED_WITH };
  const token = csrfToken();
  if (token) h["X-CSRF-Token"] = token;
  return h;
}

/** The message of a failed response's {"detail": ...}, as api() reports it. */
export function errorDetail(body: unknown): string {
  return describe((body as { detail?: unknown } | null)?.detail);
}

function csrfToken(): string {
  // mch_csrf: a sign-in from before the rename to MeshHome, still valid.
  const m = document.cookie.match(/(?:^|;\s*)mh_csrf=([^;]+)/) ?? document.cookie.match(/(?:^|;\s*)mch_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

function describe(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d) => (typeof d?.msg === "string" ? d.msg.replace(/^Value error, /, "") : "Invalid input"))
      .join("; ");
  }
  return "Request failed";
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const method = (rest.method ?? (json !== undefined ? "POST" : "GET")).toUpperCase();
  const h = new Headers(headers);
  if (method !== "GET") {
    h.set("X-Requested-With", REQUESTED_WITH);
    const token = csrfToken();
    if (token) h.set("X-CSRF-Token", token);
  }
  if (json !== undefined) h.set("Content-Type", "application/json");
  const res = await fetch(path, {
    ...rest,
    method,
    headers: h,
    credentials: "same-origin",
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, describe((data as { detail?: unknown }).detail));
  return data as T;
}

// ---- types (mirror backend schemas) ---------------------------------------------------

export type RadioMode = "simulated" | "tcp" | "hat" | "none";
/** The mesh technology MeshHome runs: contacts, channels, messages and tracking follow it. */
export type RadioTech = "meshcore" | "meshtastic";

export interface RadioConfig {
  /** With the radio HAT, what the HAT runs. */
  tech: RadioTech;
  mode: RadioMode;
  host: string;
  port: number;
  paused: boolean;
  sim_interval_seconds: number;
}

export interface Me {
  username: string;
  home_name: string;
}

/** A signed-in browser (Account → Signed-in devices). */
export interface SignedInDevice {
  id: string;
  user_agent: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
}

export type MessageState =
  | "received"
  | "queued"
  | "sending"
  | "accepted"
  | "acknowledged"
  | "no_ack"
  | "uncertain"
  | "failed"
  | "expired";

export interface Message {
  id: string;
  position: number;
  conversation_id: string;
  direction: "in" | "out";
  sender_label: string | null;
  sender_key_prefix: string | null;
  body: string;
  sender_timestamp: number | null;
  created_at: string;
  state: MessageState;
  error: string | null;
  duplicate_count: number;
  is_simulated: boolean;
  client_message_id: string | null;
  meta: Record<string, unknown>;
  /** Signed channel messages: how the signature checks out (null: not signed). */
  signature?: MessageSignature | null;
}

/** self: sent by this radio; contact: signed by one of the radio's contacts; known: valid, but the
 *  signer isn't a contact; unknown: signed by a key this radio hasn't heard yet; invalid: doesn't match. */
export type SignatureState = "self" | "contact" | "known" | "unknown" | "invalid";

export interface MessageSignature {
  state: SignatureState;
  key_id: string;
  signer_name: string | null;
  signer_key: string | null;
}

/** This radio's own contact, for sharing (GET /api/contacts/me). */
export interface MyContact {
  name: string;
  public_key: string;
  kind: number;
  uri: string;
}

export interface Conversation {
  id: string;
  kind: "channel" | "dm";
  title: string;
  favorite: boolean;
  muted: boolean;
  sound: "on" | "off" | null;
  blocked: boolean;
  last_message_at: string | null;
  last_position: number;
  read_position: number;
  unread: number;
  is_simulated: boolean;
  archived: boolean;
  channel_slot: number | null;
  contact_id: string | null;
  contact_public_key: string | null;
  peer_prefix: string | null;
  max_bytes: number;
  sign_messages?: boolean;
  contacts_only?: boolean;
  preview: {
    body: string;
    direction: "in" | "out";
    sender_label: string | null;
    state: MessageState;
    created_at: string;
  } | null;
}

export interface MessagePage {
  messages: Message[];
  has_more: boolean;
}

export interface Contact {
  id: string;
  public_key: string;
  name: string;
  alias: string | null;
  kind: number;
  last_advert_at: string | null;
  on_radio: boolean;
  favorite: boolean;
  blocked: boolean;
  is_simulated: boolean;
  conversation_id: string | null;
  /** Meshtastic nodes: "!a1b2c3d4" (public_key is then MeshHome's key for the node, not a MeshCore key). */
  node_id?: string | null;
}

export interface ContactPage {
  items: Contact[];
  total: number;
  page: number;
  page_size: number;
}

export interface ContactDetail extends Contact {
  lat: number | null;
  lon: number | null;
  path_len: number; // -1 flood, 0 direct, n hops
  path_hops: string[];
  path_hash_size: number;
  messages_received: number;
  messages_sent: number;
  /** Null when no preferred repeater is set (Settings → Radio), or for the repeater itself. */
  preferred_route?: PreferredRoute | null;
  meshtastic?: MeshtasticContact | null;
}

export interface MeshtasticContact {
  short_name: string | null;
  role: string | null;
  hw_model: number | null;
  /** 101: on external power. */
  battery_level: number | null;
  voltage: number | null;
  snr: number | null;
  hops_away: number | null;
  via_mqtt: boolean;
  /** It has a public key: direct messages to it are end-to-end encrypted. */
  encrypted_dms: boolean;
}

/** The preferred repeater as it applies to one contact. */
export interface PreferredRoute {
  repeater_key: string;
  repeater_name: string | null;
  enabled: boolean;
  /** The remembered route through the repeater; [] until one is learned. */
  hops: string[];
  source: "radio" | "message" | "advert" | "manual" | null;
  learned_at: string | null;
  /** Not used until then, after attempts on it went unanswered. */
  paused_until: string | null;
  repeater_available: boolean;
}

export interface RoutingConfig {
  preferred_repeater: string | null;
}

export interface RadioStatus {
  state:
    | "starting"
    | "disabled"
    | "not_configured"
    | "paused"
    | "connecting"
    | "connected"
    | "backoff"
    | "lock_unavailable";
  detail: string;
  mode: RadioMode;
  tech: RadioTech;
  is_simulated: boolean;
  radio_name: string | null;
  connected_since: number | null;
  last_interaction_at: number | null;
  last_error: string | null;
  next_retry_at: number | null;
  reconnects: number;
  received: number;
  sent: number;
  storage_warning: string | null;
}

export interface Status {
  app: { version: string; radio_enabled_env: boolean };
  database: { ok: boolean; messages: number };
  radio: RadioStatus;
  radio_config: { tech: RadioTech; mode: RadioMode; host: string; port: number; paused: boolean };
  realtime_clients: number;
  gaps: { started_at: string; ended_at: string | null; reason: string; open: boolean }[];
  server_time: number;
}

export interface Device {
  radio: {
    id: string;
    name: string;
    public_key: string;
    is_simulated: boolean;
    device_info: Record<string, unknown>;
    rf: Record<string, number | null>;
    last_connected_at: string | null;
    live: boolean;
  } | null;
  channels: { slot: number; name: string; generation: number; active: boolean }[];
  contacts: number;
}

export interface SearchHit extends Message {
  conversation_title: string;
}

export interface ConversationInfo {
  conversation: Conversation;
  created_at: string;
  radio_name: string;
  contact: {
    id: string;
    name: string;
    alias: string | null;
    public_key: string;
    kind: number;
    last_advert_at: string | null;
    on_radio: boolean;
  } | null;
  channel: { slot: number; name: string; generation: number; active: boolean; flood_scope: string | null } | null;
  stats: {
    total: number;
    incoming: number;
    outgoing: number;
    first_message_at: string | null;
    last_message_at: string | null;
  };
  delete_action: "clear" | "delete";
}

export interface MapConfig {
  tile_url: string;
  attribution: string;
  max_zoom: number;
  /** Name the place at a node's position, looked up by the server (OpenStreetMap Nominatim). */
  place_names: boolean;
  /** Use the tiles saved on this server (Settings → Map → Offline map) instead of the tile server. */
  offline: boolean;
}

/** GET /api/settings/app-install: "Install as an app" (HTTPS only). */
export interface AppInstall {
  enabled: boolean;
  /** This page reached the server over HTTPS (needed to turn it on). */
  https: boolean;
}

/** GET /api/places: the place at a position, e.g. "Springfield, Illinois, US". */
export interface Place {
  name: string | null;
  enabled: boolean;
  source: string;
}

/** A contact matching a key prefix (GET /api/contacts/lookup). */
export interface ContactMatch extends Contact {
  lat: number | null;
  lon: number | null;
  /** From your radio's advertised position, when both are known. */
  distance_km: number | null;
}

export interface ContactLookup {
  prefix: string;
  items: ContactMatch[];
}

export interface MapNode {
  id: string;
  public_key: string;
  name: string;
  alias: string | null;
  kind: number;
  lat: number;
  lon: number;
  last_advert_at: string | null;
  on_radio: boolean;
  is_simulated: boolean;
  conversation_id: string | null;
}

export interface MapData {
  gateways: { name: string; lat: number; lon: number; is_simulated: boolean; live: boolean }[];
  nodes: MapNode[];
  without_location: number;
  tiles: MapConfig;
  offline: OfflineSaved | null;
}

export interface SetupStatus {
  needs_setup: boolean;
  version: string;
  release_url: string | null;
  native_install?: boolean;
  radio_hat_ready?: boolean;
  /** What the HAT runs: MeshHome runs the same. */
  radio_hat_firmware?: RadioTech | null;
}

export type HatFirmware = "meshcore" | "meshtastic";

export type HatModel = "rak6421" | "hackergadgets-aio";

export interface RadioHatInfo {
  available: boolean;
  unavailable_reason: string | null;
  firmware: HatFirmware;
  available_firmware: Record<HatFirmware, boolean>;
  unavailable_reasons: Record<HatFirmware, string | null>;
  meshtastic_version: string | null;
  meshtastic_module: string | null;
  meshtastic_slot: number | null;
  /** Which HAT: the one set up, else the one its EEPROM names, else the RAK6421. */
  hat_model: HatModel;
  hat_model_name: string;
  detected_model: HatModel | null;
  /** Every HAT MeshHome can set up, with what each can run here. */
  hat_models: { id: HatModel; name: string; available_firmware: Record<HatFirmware, boolean>; unavailable_reasons: Record<HatFirmware, string | null> }[];
  /** What the Pi's boot configuration still lacks for the HAT, as the installer last saw it. */
  boot_missing: string | null;
  phase: "absent" | "checking" | "installing" | "rebooting" | "needs_reboot" | "ready" | "stopped";
  model: string | null;
  board: "pi4" | "pi5" | null;
  hat_product: string | null;
  /** The HAT's own clock chip answers: evidence that a HAT without an ID is there (null: it has no clock). */
  hat_clock?: boolean | null;
  spi_device: boolean;
  service: { installed?: boolean; active?: boolean; state?: string; restarts?: number | null; condition_met?: boolean };
  installed_version: string | null;
  pinned_version: string | null;
  last_message: string | null;
  last_state: string | null;
  updated_at: number | null;
  host: string;
  port: number;
  request_pending: boolean;
}

export type ChannelKeyKind = "none" | "public" | "hashtag" | "private";
export type TelemetryMode = 0 | 1 | 2;

export interface NodeConfig {
  simulated: boolean;
  firmware: { version_code: number; version: string | null; build: string | null; model: string | null };
  identity: { name: string; lat: number | null; lon: number | null; share_location: boolean };
  radio: {
    freq_mhz: number;
    bw_khz: number;
    sf: number;
    cr: number;
    tx_power_dbm: number;
    max_tx_power_dbm: number | null;
    repeat: boolean | null;
  };
  behavior: {
    auto_add_contacts: boolean;
    multi_acks: number;
    path_hash_mode: number | null;
    default_flood_scope: string | null;
    /** When the contact list is full: replace the contact heard from longest ago. Null: firmware without it. */
    overwrite_oldest: boolean | null;
    /** How many contacts the radio holds. */
    max_contacts: number | null;
  };
  telemetry: { base: TelemetryMode; location: TelemetryMode; environment: TelemetryMode };
  tuning: { rx_delay: number; airtime_factor: number } | null;
  channels: { slot: number; name: string; key: ChannelKeyKind; flood_scope?: string | null }[];
  max_channels: number;
  custom_vars: Record<string, string> | null;
}

export type UpdateState = "queued" | "downloading" | "installing" | "migrating" | "restarting" | "done" | "failed" | "rolled_back";

export interface UpdateStatus {
  state: UpdateState;
  version: string;
  message: string;
  log_tail?: string[];
  updated_at: number;
}

export interface UpdateInfo {
  current_version: string;
  install_kind: "native" | "container";
  checks_enabled: boolean;
  checked_at: number | null;
  error: string | null;
  latest: { version: string; url: string; notes: string; published_at: string | null; has_native_package: boolean } | null;
  installed: { version: string; url: string; notes: string; published_at: string | null } | null;
  update_available: boolean;
  can_install: boolean;
  command?: string;
  legacy_layout?: boolean;
  status: UpdateStatus | null;
}

export interface NetworkSnapshot {
  app_port: number;
  bind: string;
  https_enabled: boolean;
  hostname: string | null;
  /** A second hostname on the same certificate (e.g. Wi-Fi and Ethernet with different addresses). */
  alt_hostname?: string | null;
  https_port: number;
  redirect_http: boolean;
  email: string | null;
  staging: boolean;
  dns_provider: string;
  credentials_provider: string | null; // credentials are saved for this provider (never shown)
  acme_client: "lego" | "certbot" | null;
  propagation_seconds: number; // 0 = automatic
  token_saved: boolean;
  https_packages_installed: boolean;
  auto_renew: boolean;
  /** Why the last attempt to turn HTTPS on failed (null once it is on, or turned off on purpose). */
  https_error?: string | null;
  updated_at: number;
}

export interface NetworkStatus {
  state: "queued" | "applying" | "installing" | "certificate" | "restarting" | "done" | "failed";
  message: string;
  log_tail?: string[];
  updated_at: number;
}

export interface NetworkInfo {
  install_kind: "native" | "container";
  configurable: boolean;
  config: NetworkSnapshot | null;
  certificate: { host: string; not_after: string; issuer?: string } | null;
  status: NetworkStatus | null;
  in_progress: boolean;
  providers: DnsProvider[];
}

export interface DnsProviderField {
  env: string;
  label: string;
  secret: boolean;
  required: boolean;
  kind?: "text" | "choice" | "json";
  default?: string;
  choices?: string[];
}

export interface DnsProvider {
  id: string;
  name: string;
  lego: string;
  fields: DnsProviderField[];
  help: string;
  note: string | null;
  docs: string;
}

export type ApiKeyScope = "read" | "write";

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scope: ApiKeyScope;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  expired: boolean;
}

export interface ApiKeyCreated {
  key: string;
  api_key: ApiKey;
}

export interface RadioPreset {
  id: string;
  title: string;
  freq_mhz: number;
  bw_khz: number;
  sf: number;
  cr: number;
  path_hash_size: number | null;
}

export interface PresetList {
  source: "live" | "bundled";
  updated: string | null;
  info_message: string | null;
  presets: RadioPreset[];
}

// ---- remote administration (repeaters, room servers) ----------------------------------

export type RemoteKind = "status" | "telemetry" | "acl" | "neighbours" | "owner" | "regions";

export interface RemoteSection<T = Record<string, unknown>> {
  data: T;
  at: string;
}

export interface RemoteStatus {
  bat: number;
  tx_queue_len: number;
  noise_floor: number;
  last_rssi: number;
  nb_recv: number;
  nb_sent: number;
  airtime: number;
  uptime: number;
  sent_flood: number;
  sent_direct: number;
  recv_flood: number;
  recv_direct: number;
  full_evts: number;
  last_snr: number;
  direct_dups: number;
  flood_dups: number;
  rx_airtime: number;
  recv_errors: number;
}

export interface RemoteNeighbours {
  neighbours_count: number;
  results_count: number;
  neighbours: { pubkey: string; secs_ago: number; snr: number }[];
}

export interface RemoteState {
  contact: { id: string; name: string; public_key: string; kind: number; lat: number | null; lon: number | null };
  simulated: boolean;
  radio_connected: boolean;
  session: { admin: boolean; permissions: number | null; at: string } | null;
  busy: boolean;
  names: Record<string, string>;
  sections: {
    status?: RemoteSection<RemoteStatus>;
    telemetry?: RemoteSection<{ lpp: { channel: number; type: string; value: unknown }[] }>;
    acl?: RemoteSection<{ acl: { key: string; perm: number }[] }>;
    neighbours?: RemoteSection<RemoteNeighbours>;
    owner?: RemoteSection<{ text: string }>;
    regions?: RemoteSection<{ text: string }>;
  };
  values: Record<string, { value: string; at: string }>;
  console: { at: string; dir: "out" | "in" | "note"; text: string }[];
}


// ---- one message: details, sender, paths ----------------------------------------------

export interface ContactBrief {
  id: string;
  name: string;
  alias: string | null;
  public_key: string;
  kind: number;
  last_advert_at: string | null;
  on_radio: boolean;
  favorite: boolean;
  blocked: boolean;
}

export interface MessagePath {
  hops: { hash: string; names: string[] }[];
  hash_size: number | null;
  route: "flood" | "direct" | null;
  snr: number | null;
  rssi: number | null;
}

export interface MessageInfo {
  message: Message;
  conversation_kind: "dm" | "channel";
  sender: { label: string | null; key_prefix: string | null; contact: ContactBrief | null; match: "key" | "name" | null };
  received: {
    snr: number | null;
    rssi: number | null;
    route: "flood" | "direct" | null;
    hops: number | null;
    path_hash_size: number | null;
  };
  paths: MessagePath[];
}

// ---- bot apps (Settings → Bot → Apps) ----------------------------------------------------------

export interface BotAppOption {
  value: string;
  label: string;
}

export interface BotAppSetting {
  key: string;
  label: string;
  /** groups: "name: id, id" per line. select: one of `options`, or of `options_by[<depends_on's value>]`. */
  type: "host" | "text" | "secret" | "groups" | "select";
  required: boolean;
  placeholder: string;
  help: string;
  options?: BotAppOption[] | null;
  depends_on?: string | null;
  options_by?: Record<string, BotAppOption[]> | null;
  /** select: chosen while nothing is saved. */
  default?: string | null;
}

export interface BotAppInfo {
  id: string;
  name: string;
  version: string;
  summary: string;
  /** Catalog category, e.g. "Weather" ("Other" when an app has none). */
  category: string;
  description: string;
  author: string;
  homepage: string;
  /** group: the groups setting a command reads; it's sent as "/<name> <group>". */
  commands: { name: string; help: string; group?: string | null }[];
  settings: BotAppSetting[];
  /** What it talks to, as phrases: "contacts api.example.com", "receives data from a device on your local network". */
  contacts: string[];
}

export interface BotAppCatalogEntry extends BotAppInfo {
  installed: boolean;
  compatible: boolean;
  min_meshhome: string;
}

export interface BotAppInstalled extends BotAppInfo {
  enabled: boolean;
  values: Record<string, string>;
  secrets_set: string[];
  update: { version: string; changes: string[] } | null;
  /** Apps whose data a device sends to MeshHome (a push source). */
  push?: { path: string; help: string; format: string; max_age: number; received_at: string | null } | null;
  /** Why it needs settings before it can answer (e.g. an update changed a list of choices). */
  problem?: string | null;
}

export interface BotAppsState {
  installed: BotAppInstalled[];
  catalog: BotAppCatalogEntry[];
  catalog_source: "online" | "bundled";
  catalog_error: string | null;
  /** The catalog's categories, from its apps. */
  categories: string[];
}

// ---- sensors attached to the Pi (GET /api/sensors) ----------------------------------------------

export interface SensorsConfig {
  environment: boolean;
  gnss: boolean;
  gnss_device: string;
  update_location: boolean;
  location_min_move_m: number;
  units: "metric" | "imperial";
}

export interface EnvReading {
  temperature_c: number;
  humidity: number | null;
  pressure_hpa: number | null;
  gas_ohms: number | null;
  at: number;
}

export interface GnssReading {
  fix?: boolean;
  lat?: number;
  lon?: number;
  alt_m?: number;
  satellites?: number | null;
  hdop?: number;
  utc?: string;
  at?: number;
  fix_at?: number;
}

export interface SensorsState {
  /** False in a container (Docker, Kubernetes): only a Raspberry Pi / Debian install reads sensors. */
  available: boolean;
  environment: { status: "off" | "not_found" | "ok" | "error"; address: number | null; reading: EnvReading | null };
  gnss: {
    status: "off" | "not_found" | "silent" | "no_fix" | "fix" | "error";
    device: string | null;
    reading: GnssReading | null;
    location_update: { at: number; lat: number; lon: number; moved_m: number | null } | null;
  };
  /** The battery-backed clock (rtc0), e.g. on a HackerGadgets RPi-AIO HAT. */
  clock?: { status: "off" | "not_found" | "not_set" | "ok" | "off_time"; name: string | null; offset_s: number | null };
  config: SensorsConfig;
}

export interface SensorHistory {
  hours: number;
  points: { at: string; temperature_c: number | null; humidity: number | null; pressure_hpa: number | null; gas_ohms: number | null }[];
}

// ---- tracking and the offline map ------------------------------------------------------

export type Units = "metric" | "imperial";

export interface TrackingConfig {
  enabled: boolean;
  back_off: boolean;
  trail_minutes: number;
}

/** The app-wide units setting: radio sensors, the /env bot reply and tracking. */
export interface UnitsConfig {
  units: Units;
}

export interface TrackPoint {
  at: string;
  lat: number;
  lon: number;
  alt_m: number | null;
  source: "telemetry" | "advert" | "meshtastic";
}

export type TrackStatus = "ok" | "no_position" | "no_answer" | "error" | "new";

export interface TrackedDevice {
  id: string;
  /** "meshcore": a contact asked on a schedule; "meshtastic": a node whose broadcasts are recorded. */
  source: "meshcore" | "meshtastic";
  contact_id: string | null;
  public_key: string | null;
  node_id: string | null;
  name: string;
  label: string | null;
  color: string;
  interval_s: number;
  polling: boolean;
  show: boolean;
  status: TrackStatus;
  status_detail: string | null;
  failures: number;
  last_poll_at: string | null;
  last_reply_at: string | null;
  battery_v: number | null;
  battery_pct: number | null;
  battery_low: boolean;
  /** Meshtastic: it reports running on external power. */
  external_power: boolean;
  /** Its latest telemetry, each group with when it was reported. */
  telemetry: TrackerTelemetry | null;
  course_id: string | null;
  progress: CourseProgress | null;
  pace: TrackPace | null;
  link: ReplyLink | null;
  sensors: TrackSensors | null;
  current_radio: boolean;
  is_simulated: boolean;
  next_poll_in: number | null;
  asking: boolean;
  last_position: TrackPoint | null;
  trail: TrackPoint[];
}

export interface CourseProgress {
  course_id: string;
  course_name: string;
  color: string;
  auto: boolean;
  total_m: number;
  along_m: number | null;
  pct: number | null;
  off_course_m: number | null;
  finished: boolean;
  at: string;
}

export interface TrackPace {
  speed_mps: number;
  basis: "course" | "straight";
  moving: boolean;
  remaining_m: number | null;
  eta_at: string | null;
}

export interface ReplyLink {
  at: string;
  route: "direct" | "flood" | "mesh";
  hops: { hash: string; name: string | null }[];
  snr: number | null;
  rssi: number | null;
}

export interface TrackSensors {
  at: string;
  temp_c: number | null;
  pressure_hpa: number | null;
  baro_alt_m: number | null;
  humidity: number | null;
  lux: number | null;
}

export interface TrackerTelemetry {
  device: {
    at: number;
    battery_pct: number | null;
    voltage: number | null;
    channel_util: number | null;
    air_util_tx: number | null;
    uptime_s: number | null;
  } | null;
  environment: {
    at: number;
    temp_c: number | null;
    humidity: number | null;
    pressure_hpa: number | null;
    lux: number | null;
    baro_alt_m: number | null;
  } | null;
}

export interface TelemetryPoint {
  at: string;
  battery_v: number | null;
  battery_pct: number | null;
  temp_c: number | null;
  humidity: number | null;
  pressure_hpa: number | null;
  lux: number | null;
  snr: number | null;
  rssi: number | null;
  hops: number | null;
}

export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface OfflineSaved {
  tiles: number;
  bytes: number;
  min_zoom: number | null;
  max_zoom: number | null;
  source: string | null;
  source_name: string | null;
  attribution: string | null;
  bounds: Bounds | null;
  downloaded_at: string | null;
}

export interface TrackingData {
  config: TrackingConfig;
  units: Units;
  radio_connected: boolean;
  intervals: number[];
  base: { name: string; lat: number; lon: number } | null;
  devices: TrackedDevice[];
  tiles: MapConfig;
  offline: OfflineSaved;
  /** The technology in use: only its trackers are listed. */
  tech: RadioTech;
}

/** The Meshtastic radio's settings (GET /api/node/meshtastic). */
export interface MtConfig {
  node: {
    num: number;
    node_id: string;
    long_name: string;
    short_name: string;
    firmware: string | null;
    role: string;
    lat: number | null;
    lon: number | null;
  };
  lora: { region: string; preset: string; hop_limit: number; tx_power_dbm: number; tx_enabled: boolean };
  channels: MtChannel[];
  regions: string[];
  presets: string[];
  roles: string[];
}

export interface MtChannel {
  index: number;
  name: string;
  /** An unnamed primary channel goes by its preset ("LongFast"). */
  display_name: string;
  primary: boolean;
  key: "default" | "private" | "none";
  /** 32: exact positions; 13: about 1.5 km; 0: none. */
  position_precision: number;
}

export interface MtLinkPreview {
  channels: { name: string; key: "default" | "private" | "none" }[];
  region: string | null;
  preset: string | null;
}

export interface MeshNode {
  num: number;
  node_id: string;
  long_name: string | null;
  short_name: string | null;
  role: string | null;
  last_heard_at: string | null;
  has_position: boolean;
  position_at: string | null;
  battery_level: number | null;
  hops_away: number | null;
  snr: number | null;
  simulated: boolean;
  tracked: boolean;
  is_self: boolean;
}

export interface Course {
  id: string;
  name: string;
  color: string;
  visible: boolean;
  distance_m: number;
  segments: [number, number][][];
  waypoints: { name: string; lat: number; lon: number }[];
  created_at: string;
}

export interface OfflineJob {
  state: "idle" | "running" | "done" | "cancelled" | "error";
  source: string | null;
  total: number;
  done: number;
  skipped: number;
  missing: number;
  failed: number;
  error: string | null;
  started_at: number | null;
  finished_at: number | null;
}

export interface OfflineMapState {
  sources: { id: string; name: string; max_zoom: number; attribution: string; note: string }[];
  max_tiles: number;
  saved: OfflineSaved;
  job: OfflineJob;
}

// ---- Settings → Health & logs ------------------------------------------------------------------

export type HealthStatus = "ok" | "info" | "warn" | "bad" | "off";

export interface HealthItem {
  id: string;
  title: string;
  status: HealthStatus;
  summary: string;
  detail: string | null;
  fix: string[];
  facts: { label: string; value: string }[];
  link: string | null;
  link_label: string | null;
  /** Its component in the log. */
  logs: string | null;
  since: number | null;
}

export interface HealthReport {
  checked_at: number;
  version: string;
  started_at: number;
  install_kind: string;
  overall: "ok" | "warn" | "bad";
  summary: string;
  items: HealthItem[];
  /** Warnings and errors in the last 24 hours, per component. */
  problems: { component: string; label: string; count: number; last_at: number; latest: string; level: string }[];
}

export type LogLevel = "INFO" | "WARNING" | "ERROR" | "CRITICAL";

export interface LogLine {
  id: number | null;
  seq: number | null;
  first_at: number;
  last_at: number;
  count: number;
  level: LogLevel;
  component: string;
  event: string | null;
  message: string;
  detail: string | null;
  saved: boolean | null;
}

export interface LogPage {
  items: LogLine[];
  more: boolean;
  error: string | null;
  components: Record<string, string>;
  since: number | null;
  kept: number | null;
}
