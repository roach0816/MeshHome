import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Cpu, Loader2, Power, RotateCw, Trash2 } from "lucide-react";
import { api, type Device, type HatFirmware, type HatModel, type RadioHatInfo } from "../lib/api";
import { Dialog } from "./Dialog";
import { Select } from "./SettingsKit";
import { Button, ErrorText, Field } from "./ui";

const BUSY = new Set(["checking", "installing", "rebooting"]);
const EU_FREQ = 869.618;

export function useRadioHat(enabled = true) {
  return useQuery({
    queryKey: ["radio-hat"],
    queryFn: () => api<RadioHatInfo>("/api/system/radio-hat"),
    enabled,
    // Follow the root helper closely while it works; otherwise an occasional refresh is enough.
    refetchInterval: (q) => (q.state.data && (BUSY.has(q.state.data.phase) || q.state.data.request_pending) ? 2000 : 30000),
  });
}

function boardName(b: RadioHatInfo["board"]) {
  return b === "pi5" ? "Raspberry Pi 5" : b === "pi4" ? "Raspberry Pi 4" : "this computer";
}

type InstallBody = { action: "install"; firmware: HatFirmware; hat_model: HatModel; slot?: 1 | 2; module?: "13300" | "13302"; use?: boolean };

const FIRMWARE_NAME: Record<HatFirmware, string> = { meshcore: "MeshCore (ZephCore)", meshtastic: "Meshtastic (meshtasticd)" };

/** What a HAT can run here: the installer's last findings for the HAT set up, else the HAT's own. */
function modelAvailability(h: RadioHatInfo, model: HatModel) {
  const m = h.hat_models?.find((x) => x.id === model);
  if (model === h.hat_model || !m) return { available: h.available_firmware, reasons: h.unavailable_reasons };
  return { available: m.available_firmware, reasons: m.unavailable_reasons };
}

/** Which HAT is on the Pi (the RPi-AIO may not identify itself, so it's chosen here). */
function HatModelField({ h, value, onChange }: { h: RadioHatInfo; value: HatModel; onChange: (v: HatModel) => void }) {
  const models = h.hat_models ?? [{ id: "rak6421" as const, name: "RAK6421 WisMesh Pi HAT" }];
  return (
    <Field
      label="Which HAT"
      htmlFor="hat-model"
      hint={h.detected_model ? `The Pi reports a ${models.find((m) => m.id === h.detected_model)?.name ?? "HAT"}.` : undefined}
    >
      <Select
        id="hat-model"
        value={value}
        options={models.map((m) => ({
          value: m.id,
          label: m.id === "hackergadgets-aio" ? `${m.name} (RTL-SDR, LoRa, GPS, clock)` : `${m.name} (RAK13300 / RAK13302)`,
        }))}
        onChange={onChange}
      />
    </Field>
  );
}

/** What setting up the HackerGadgets RPi-AIO changes on the Pi besides the radio software. */
function AioChanges() {
  return (
    <>
      <li>
        Turns on SPI1 for its LoRa radio, I²C for its battery-backed clock and the serial port for its GPS, and turns off the serial login console:
        the Pi then needs one restart
      </li>
      <li>Sets the time from the HAT's clock at every startup (on a Pi 5 it replaces the Pi's own clock). Its GPS shows in Settings → Sensors</li>
    </>
  );
}

/** Which RAK module, in which IO slot: meshtasticd needs to be told (ZephCore uses slot 1). */
function SlotFields({
  slot,
  module,
  onSlot,
  onModule,
}: {
  slot: 1 | 2;
  module: "13300" | "13302";
  onSlot: (v: 1 | 2) => void;
  onModule: (v: "13300" | "13302") => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Radio module" htmlFor="hat-module">
        <Select
          id="hat-module"
          value={module}
          options={[
            { value: "13300" as const, label: "RAK13300" },
            { value: "13302" as const, label: "RAK13302 (1 W)" },
          ]}
          onChange={onModule}
        />
      </Field>
      <Field label="In IO slot" htmlFor="hat-slot">
        <Select
          id="hat-slot"
          value={slot}
          options={[
            { value: 1 as const, label: "Slot 1" },
            { value: 2 as const, label: "Slot 2" },
          ]}
          onChange={onSlot}
        />
      </Field>
    </div>
  );
}

/**
 * Settings → Radio connection → "Radio HAT on this Pi": set up, follow, restart, switch or remove
 * the radio software that drives the HAT (a RAK6421 or a HackerGadgets RPi-AIO): ZephCore (MeshCore)
 * or meshtasticd (Meshtastic).
 * While the HAT is MeshHome's radio, MeshHome runs what it runs. System changes are made by the installer's
 * root helper; this panel only sends requests and shows its progress.
 */
export function RadioHatPanel({
  connected,
  beforeReboot,
  tech = "meshcore",
}: {
  connected: boolean;
  /** The technology chosen above: what a new setup installs first. */
  tech?: HatFirmware;
  // Saves "Radio HAT on this Pi" as the radio mode when it is chosen but not saved yet, so the
  // choice survives the restart.
  beforeReboot?: () => Promise<unknown>;
}) {
  const qc = useQueryClient();
  const hat = useRadioHat();
  const device = useQuery({ queryKey: ["device"], queryFn: () => api<Device>("/api/device"), enabled: connected });
  const [confirm, setConfirm] = useState<null | "reboot" | "remove">(null);
  // What a new setup installs: the mesh chosen above (the only place it's chosen).
  const choice = tech;
  const [slot, setSlot] = useState<1 | 2>(1);
  const [module, setModule] = useState<"13300" | "13302">("13300");
  const [hatModel, setHatModel] = useState<HatModel | null>(null);
  const act = useMutation({
    mutationFn: async (action: "remove" | "restart" | "reboot" | InstallBody) => {
      if (action === "reboot") await beforeReboot?.();
      return api("/api/system/radio-hat", { method: "POST", json: typeof action === "string" ? { action } : action });
    },
    onSuccess: () => {
      setConfirm(null);
      // Switching the HAT switches what MeshHome runs: everything is read again.
      qc.invalidateQueries();
    },
  });
  const h = hat.data;
  // The HAT to set up: as chosen here, else the one set up (or detected).
  const model: HatModel = hatModel ?? h?.hat_model ?? "rak6421";
  const install = (firmware: HatFirmware) =>
    // use: the HAT becomes MeshHome's radio, running that mesh.
    act.mutate(
      firmware === "meshtastic" && model === "rak6421"
        ? { action: "install", firmware, hat_model: model, slot, module, use: true }
        : { action: "install", firmware, hat_model: model, use: true },
    );

  if (hat.isPending) return <p className="text-sm text-muted">Checking for a radio HAT…</p>;
  if (!h) return <ErrorText error={hat.error} />;
  const avail = modelAvailability(h, model);
  const modelName = h.hat_models?.find((m) => m.id === model)?.name ?? h.hat_model_name ?? "radio HAT";

  const pending = h.request_pending || act.isPending;
  const failed = h.last_state === "failed" && !BUSY.has(h.phase);
  const freq = Number(device.data?.radio?.rf?.freq_mhz ?? NaN);
  const fw = h.firmware ?? "meshcore";
  const version = fw === "meshtastic" ? h.meshtastic_version?.replace(/~.*/, "") : h.installed_version;

  return (
    <div className="space-y-3 rounded-lg border border-line p-3">
      <p className="flex items-start gap-2 text-sm">
        <Cpu className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
        <span>
          <span className="font-medium">{h.model ?? boardName(h.board)}</span>
          {h.hat_product ? (
            <> · HAT: {h.hat_product}</>
          ) : h.phase !== "absent" ? (
            // The Pi read no ID from a HAT: this is the one chosen at setup. Say what backs it up, if anything.
            <>
              {" "}
              · {h.hat_model_name} <span className="text-muted">({h.hat_clock ? "chosen at setup; its clock chip is responding" : "chosen at setup; the Pi didn't read an ID from it"})</span>
            </>
          ) : h.board ? (
            <span className="text-muted"> · no HAT reported</span>
          ) : null}
        </span>
      </p>

      {!h.available && h.phase !== "absent" && (
        <p className="flex items-start gap-2 rounded-md bg-warn/10 px-3 py-2 text-sm text-ink">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
          {h.unavailable_reason}
        </p>
      )}

      {h.phase === "absent" && (
        <div className="space-y-3 text-sm">
          {h.board && <HatModelField h={h} value={model} onChange={setHatModel} />}
          {!avail.available?.[choice] ? (
            <p className="flex items-start gap-2 rounded-md bg-warn/10 px-3 py-2 text-ink">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
              {avail.reasons?.[choice] ?? h.unavailable_reason}
            </p>
          ) : choice === "meshcore" ? (
            <>
              <p>
                MeshHome installs <strong>ZephCore</strong>, the MeshCore firmware ported to Linux, to drive the {modelName} as
                MeshHome's radio. Nothing else to install by hand:
              </p>
              <ul className="list-disc space-y-1 pl-5 text-muted">
                <li>
                  Downloads ZephCore {h.pinned_version ?? ""} for the {model === "rak6421" ? boardName(h.board) : modelName} from GitHub
                  (about 5 MB, checksum verified)
                </li>
                {model === "rak6421" ? <li>Turns on SPI if needed: the Pi then needs one restart</li> : <AioChanges />}
                <li>Runs it as its own service that only this Pi can connect to (port 5000)</li>
              </ul>
            </>
          ) : (
            <>
              <p>
                MeshHome installs <strong>meshtasticd</strong>, Meshtastic for Linux, to drive the {modelName}. MeshHome then runs
                Meshtastic: its contacts, channels, messages and trackers are the Meshtastic mesh's.
              </p>
              <ul className="list-disc space-y-1 pl-5 text-muted">
                <li>Adds Meshtastic's package repository (its signing key is checked) and installs meshtasticd with apt, which keeps it up to date</li>
                {model === "rak6421" ? <li>Turns on SPI if needed: the Pi then needs one restart</li> : <AioChanges />}
                <li>Runs it as its own service that only this Pi can connect to (port 4403)</li>
              </ul>
              {model === "rak6421" && <SlotFields slot={slot} module={module} onSlot={setSlot} onModule={setModule} />}
            </>
          )}
          {!h.hat_product && (
            <p className="text-xs text-warn">
              {model === "rak6421"
                ? "The Pi did not report a HAT. Check that the RAK6421 is seated, with the radio module in its IO slot and the antenna attached, before you continue."
                : "The Pi did not report a HAT (the RPi-AIO may not identify itself). Check that it is seated, with the LoRa antenna attached, before you continue."}
            </p>
          )}
          <Button variant="primary" onClick={() => install(choice)} disabled={pending || !avail.available?.[choice]}>
            <Cpu className="size-4" aria-hidden /> Set up the radio HAT
          </Button>
        </div>
      )}

      {BUSY.has(h.phase) && (
        <p className="flex items-center gap-2 text-sm" role="status" aria-live="polite">
          <Loader2 className="size-4 animate-spin text-accent" aria-hidden />
          {h.phase === "rebooting" ? "Restarting the Pi… this page reconnects when it is back." : h.last_message || "Working…"}
        </p>
      )}

      {h.phase === "needs_reboot" && (
        <div className="space-y-2 text-sm">
          <p className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
            Restart the Pi to finish: its boot configuration was just changed. The radio starts by itself afterwards.
          </p>
          <Button onClick={() => setConfirm("reboot")} disabled={pending}>
            <Power className="size-4" aria-hidden /> Restart the Pi
          </Button>
        </div>
      )}

      {(h.phase === "ready" || h.phase === "stopped") && (
        <div className="space-y-2 text-sm">
          <p className="flex items-start gap-2">
            {h.phase === "ready" ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
            ) : (
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
            )}
            <span>
              {h.phase === "ready" ? "Radio software running" : `Radio software stopped (${h.service.state ?? "?"})`} ·{" "}
              {fw === "meshtastic" ? "Meshtastic (meshtasticd)" : "ZephCore"} {version ?? "?"} on the {h.hat_model_name ?? "radio HAT"}
              {fw === "meshtastic" && h.hat_model !== "hackergadgets-aio" && h.meshtastic_module
                ? ` · RAK${h.meshtastic_module} in slot ${h.meshtastic_slot ?? 1}`
                : ""}{" "}
              ·{" "}
              {h.host}:{h.port} (this Pi only)
              {h.service.restarts ? <span className="text-muted"> · {h.service.restarts} restarts</span> : null}
            </span>
          </p>
          {fw === "meshcore" && connected && Number.isFinite(freq) && Math.abs(freq - EU_FREQ) < 0.01 && (
            <p className="flex items-start gap-2 rounded-md bg-warn/10 px-3 py-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
              <span>
                The radio is on {EU_FREQ} MHz, ZephCore's EU/UK default. Outside Europe, set your region's frequency in{" "}
                <strong>Configure node settings → LoRa radio</strong> before sending.
              </span>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => act.mutate("restart")} disabled={pending}>
              <RotateCw className="size-4" aria-hidden /> Restart radio
            </Button>
            <Button variant="danger" onClick={() => setConfirm("remove")} disabled={pending}>
              <Trash2 className="size-4" aria-hidden /> Remove radio software
            </Button>
          </div>
        </div>
      )}

      {failed && h.last_message && (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">
          {h.last_message}
        </p>
      )}
      <ErrorText error={act.error} />

      {confirm === "reboot" && (
        <Dialog
          size="sm"
          title="Restart the Pi?"
          onClose={() => setConfirm(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirm(null)} autoFocus>
                Cancel
              </Button>
              <Button variant="primary" disabled={act.isPending} onClick={() => act.mutate("reboot")}>
                Restart now
              </Button>
            </>
          }
        >
          <p className="text-sm">
            MeshHome and the radio are unavailable for about a minute while the Pi restarts. Messages sent to you
            meanwhile may be missed.
          </p>
        </Dialog>
      )}
      {confirm === "remove" && (
        <Dialog
          size="sm"
          title="Remove the radio software?"
          onClose={() => setConfirm(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirm(null)} autoFocus>
                Cancel
              </Button>
              <Button variant="danger" disabled={act.isPending} onClick={() => act.mutate("remove")}>
                Remove
              </Button>
            </>
          }
        >
          <p className="text-sm">
            {fw === "meshtastic" ? "meshtasticd" : "ZephCore"} and its service are removed
            {fw === "meshcore" ? ", and MeshHome loses its radio until you choose another one" : ""}. The radio's identity and
            channels are kept, so setting it up again restores them.
          </p>
        </Dialog>
      )}
    </div>
  );
}

/**
 * Settings → Radio connection, on Save with the radio HAT and the other mesh chosen: switch the
 * HAT's software (ZephCore ↔ meshtasticd). The HAT becomes MeshHome's radio, running that mesh.
 */
export function SwitchHatDialog({ to, onClose }: { to: HatFirmware; onClose: () => void }) {
  const qc = useQueryClient();
  const hat = useRadioHat();
  // The HAT stays the same: only what it runs changes.
  const model: HatModel = hat.data?.hat_model ?? "rak6421";
  const [slot, setSlot] = useState<1 | 2>(1);
  const [module, setModule] = useState<"13300" | "13302">("13300");
  const go = useMutation({
    mutationFn: () =>
      api("/api/system/radio-hat", {
        method: "POST",
        json:
          to === "meshtastic" && model === "rak6421"
            ? ({ action: "install", firmware: to, hat_model: model, slot, module, use: true } satisfies InstallBody)
            : ({ action: "install", firmware: to, hat_model: model, use: true } satisfies InstallBody),
      }),
    onSuccess: () => {
      // Switching the HAT switches what MeshHome runs: everything is read again.
      qc.invalidateQueries();
      onClose();
    },
  });
  return (
    <Dialog
      title={`Switch the HAT to ${FIRMWARE_NAME[to]}?`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} autoFocus>
            Cancel
          </Button>
          <Button variant="primary" disabled={go.isPending} onClick={() => go.mutate()}>
            Switch
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {to === "meshtastic" ? (
          <>
            <p>
              The HAT runs Meshtastic instead of MeshCore, and MeshHome with it: contacts, channels, messages and trackers become
              the Meshtastic mesh's. MeshCore's are kept, and come back when you switch back.
            </p>
            <p className="text-muted">
              ZephCore's identity, contacts and channels stay on the Pi. Meshtastic is installed with apt from its own repository
              the first time (a few minutes).
            </p>
            {model === "rak6421" && <SlotFields slot={slot} module={module} onSlot={setSlot} onModule={setModule} />}
          </>
        ) : (
          <p>
            The HAT runs ZephCore again, and MeshHome runs MeshCore: its identity, contacts, channels and messages come back as
            before. Meshtastic's are kept (its channels and node list stay on the Pi) for switching back.
          </p>
        )}
        <ErrorText error={go.error} />
      </div>
    </Dialog>
  );
}
