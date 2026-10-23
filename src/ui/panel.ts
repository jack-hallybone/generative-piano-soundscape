/** The control panel, built from the settings model, so a slider the model does not have cannot be drawn. */
import { MODE_IDS, type ModeId } from "../types";
import { SETTING_SLIDERS, type SettingSliderKey } from "../settings";

/** The word on each control. `reverb` is called Space; the rest read as named. */
const SLIDER_LABELS: Record<SettingSliderKey, string> = {
  pace: "Pace",
  density: "Density",
  melody: "Melody",
  tone: "Tone",
  reverb: "Space",
  storm: "Storm",
  volume: "Volume",
};

const MODE_LABELS: Record<ModeId, string> = {
  ionian: "Ionian — bright",
  dorian: "Dorian — wistful",
  phrygian: "Phrygian — shadowed",
  lydian: "Lydian — floating",
  mixolydian: "Mixolydian — warm",
  aeolian: "Aeolian — still",
};

export interface Panel {
  sliders: Record<
    SettingSliderKey,
    { input: HTMLInputElement; out: HTMLOutputElement }
  >;
  driftKey: HTMLInputElement;
  root: HTMLSelectElement;
  mode: HTMLSelectElement;
  keyHint: HTMLParagraphElement;
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  return node;
};

/** A labelled control: the label's text, then the control itself. */
const field = (
  className: string,
  labelText: string,
  control: HTMLElement,
  ...extra: (string | Node)[]
): HTMLLabelElement => {
  const wrapper = el("label", className);
  const label = el("span", "field-label");
  label.append(labelText, ...extra);
  wrapper.append(label, control);
  return wrapper;
};

const select = (id: string, options: [string, string][]): HTMLSelectElement => {
  const node = el("select");
  node.id = id;
  for (const [value, label] of options) {
    const option = el("option");
    option.value = value;
    option.textContent = label;
    node.append(option);
  }
  return node;
};

/** `rootName` is passed in rather than imported, since `ui/` does not reach into `music/`. */
export function buildPanel(
  mount: HTMLElement,
  rootName: (pc: number) => string,
): Panel {
  const grid = el("div", "tile-grid lg");
  const sliders = {} as Panel["sliders"];
  for (const key of SETTING_SLIDERS) {
    const out = el("output", "text-muted");
    out.id = `out-${key}`;
    const input = el("input");
    Object.assign(input, {
      id: key,
      type: "range",
      min: "0",
      max: "1",
      step: "0.01",
    });
    grid.append(field("field", `${SLIDER_LABELS[key]} `, input, out));
    sliders[key] = { input, out };
  }

  const driftKey = el("input");
  Object.assign(driftKey, { id: "drift-key", type: "checkbox" });
  const driftField = el("label", "row");
  const driftLabel = el("span", "field-label");
  driftLabel.textContent = "Let the key wander";
  driftField.append(driftKey, driftLabel);

  const root = select(
    "root",
    Array.from({ length: 12 }, (_, pc) => [String(pc), rootName(pc)]),
  );
  const mode = select(
    "mode",
    MODE_IDS.map((id) => [id, MODE_LABELS[id]]),
  );
  const keyRow = el("div", "row");
  keyRow.append(field("row", "Root", root), field("row", "Mode", mode));

  // While the key wanders, Root and Mode set the key the piece returns to, not the one sounding now.
  const keyHint = el("p", "note text-muted");

  mount.replaceChildren(grid, driftField, keyRow, keyHint);
  return { sliders, driftKey, root, mode, keyHint };
}
