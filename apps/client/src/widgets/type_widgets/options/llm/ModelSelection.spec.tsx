import type { LlmModelInfo } from "@triliumnext/commons";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchProviderModelsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/llm_chat", () => ({
    fetchProviderModels: fetchProviderModelsMock
}));

// A real i18next with its default escaping, so interpolated values render as the app would render
// them. Keys without an entry come back as the key itself.
vi.mock("../../../../services/i18n", async () => {
    const i18next = (await import("i18next")).default.createInstance();
    await i18next.init({
        lng: "en",
        resources: { en: { translation: { llm: { models_load_failed: "Could not load models: {{error}}" } } } }
    });
    return { t: (key: string, options?: Record<string, unknown>) => i18next.t(key, options ?? {}) };
});

// A lightweight checkbox that records its onChange so we can toggle it directly.
const checkboxHandlers = new Map<string, (checked: boolean) => void>();
vi.mock("../../../react/FormCheckbox", () => ({
    default: ({ name, currentValue, onChange }: { name?: string; currentValue: boolean; onChange: (c: boolean) => void }) => {
        checkboxHandlers.set(name ?? "", onChange);
        return <div className="checkbox-stub" data-name={name} data-checked={String(currentValue)} />;
    }
}));

import ModelSelection from "./ModelSelection";

// `recommended` is set by the server (listProviderModels); the picker only honours it.
const MODELS: LlmModelInfo[] = [
    { id: "gpt-4.1", name: "GPT-4.1", pricing: { input: 2, output: 8 }, isDefault: true, recommended: true },
    { id: "gpt-4o", name: "GPT-4o", pricing: { input: 2.5, output: 10 }, isLegacy: true, recommended: false },
    { id: "custom", name: "Custom", recommended: true }
];

let container: HTMLDivElement | undefined;

async function renderSelection(props: Parameters<typeof ModelSelection>[0]): Promise<HTMLDivElement> {
    container = document.createElement("div");
    document.body.appendChild(container);
    const target = container;
    await act(async () => { render(<ModelSelection {...props} />, target); });
    // Flush the fetch promise + the state updates it schedules.
    await act(async () => {});
    return target;
}

/** Find a toolbar button by its (echoed i18n key) label. */
function buttonByLabel(el: HTMLElement, label: string): HTMLButtonElement | undefined {
    return [...el.querySelectorAll("button")].find(b => b.textContent?.includes(label));
}

describe("ModelSelection", () => {
    beforeEach(() => {
        fetchProviderModelsMock.mockResolvedValue(MODELS);
    });

    afterEach(() => {
        if (container) {
            render(null, container);
            container.remove();
            container = undefined;
        }
        checkboxHandlers.clear();
        fetchProviderModelsMock.mockReset();
    });

    it("fetches the provider's models and renders one checkbox per model", async () => {
        const query = { provider: "openai", apiKey: "sk-test", baseURL: "http://x/v1" };
        const el = await renderSelection({ query, selected: MODELS, onChange: vi.fn() });

        expect(fetchProviderModelsMock).toHaveBeenCalledWith(query, undefined);
        const names = [...el.querySelectorAll(".checkbox-stub")].map(node => node.getAttribute("data-name"));
        expect(names).toEqual(["model-gpt-4.1", "model-gpt-4o", "model-custom"]);
    });

    it("passes the provider's own timeout to the fetch", async () => {
        const query = { provider: "antigravity-agent" };
        await renderSelection({ query, timeoutMs: 6 * 60_000, selected: [], onChange: vi.fn() });
        expect(fetchProviderModelsMock).toHaveBeenCalledWith(query, 6 * 60_000);
    });

    it("auto-selects the server-recommended models when nothing is selected yet", async () => {
        const onChange = vi.fn();
        await renderSelection({ query: { provider: "openai" }, selected: [], onChange, autoSelectDefaults: true });
        expect(onChange).toHaveBeenCalledWith([MODELS[0], MODELS[2]]); // gpt-4o (recommended: false) excluded
    });

    it("does not auto-select when a selection already exists", async () => {
        const onChange = vi.fn();
        await renderSelection({ query: { provider: "openai" }, selected: [MODELS[0]], onChange, autoSelectDefaults: true });
        expect(onChange).not.toHaveBeenCalled();
    });

    it("refreshes the stored metadata of selected models from the listing", async () => {
        // Stored before the provider listed effort levels, with an old price; `gone` is no longer listed.
        const stale: LlmModelInfo = { id: "gpt-4.1", name: "GPT-4.1", pricing: { input: 1, output: 1 } };
        const gone: LlmModelInfo = { id: "gone", name: "Gone" };
        const fresh: LlmModelInfo = { ...MODELS[0], reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" };
        fetchProviderModelsMock.mockResolvedValue([fresh, MODELS[1], MODELS[2]]);
        const onChange = vi.fn();

        await renderSelection({ query: { provider: "openai" }, selected: [stale, gone], onChange, autoSelectDefaults: true });
        expect(onChange).toHaveBeenCalledOnce();
        expect(onChange).toHaveBeenCalledWith([fresh, gone]);
    });

    it("re-seeds the recommended models when the listing carries none of the stored selection", async () => {
        // A subscription catalog that moved on wholesale (Claude Code after a model generation):
        // every stored id is gone, and keeping them would leave the chat picker on models the
        // provider refuses while the new ones sit unticked.
        const stored: LlmModelInfo[] = [
            { id: "old-a", name: "Old A" },
            { id: "old-b", name: "Old B" }
        ];
        const onChange = vi.fn();

        await renderSelection({
            query: { provider: "claude-agent" }, selected: stored, onChange, autoSelectDefaults: false
        });
        expect(onChange).toHaveBeenCalledOnce();
        expect(onChange).toHaveBeenCalledWith([MODELS[0], MODELS[2]]);
    });

    it("leaves an empty selection untouched when auto-select is off", async () => {
        // A provider deliberately emptied to "hide all" — reopening its editor
        // must not silently re-populate it (see shouldSeedDefaultModels).
        const onChange = vi.fn();
        await renderSelection({ query: { provider: "openai" }, selected: [], onChange, autoSelectDefaults: false });
        expect(onChange).not.toHaveBeenCalled();
    });

    it("toggling a checkbox adds or removes that model", async () => {
        const onChange = vi.fn();
        await renderSelection({ query: { provider: "openai" }, selected: [MODELS[0]], onChange });

        act(() => checkboxHandlers.get("model-custom")?.(true));
        expect(onChange).toHaveBeenLastCalledWith([MODELS[0], MODELS[2]]);

        act(() => checkboxHandlers.get("model-gpt-4.1")?.(false));
        expect(onChange).toHaveBeenLastCalledWith([]);
    });

    it("select-all / select-none toggles the whole list", async () => {
        const onChange = vi.fn();
        const el = await renderSelection({ query: { provider: "openai" }, selected: [], onChange });

        const selectAll = buttonByLabel(el, "llm.models_select_all");
        act(() => selectAll?.click());
        expect(onChange).toHaveBeenLastCalledWith(MODELS);
    });

    it("marks the default among the selected models, falling back to the first", async () => {
        const el = await renderSelection({ query: { provider: "openai" }, selected: [MODELS[2], MODELS[0]], onChange: vi.fn() });
        expect(el.querySelector(".model-selection-row:nth-child(1) .model-selection-default")?.textContent).toBe("llm.models_default");
        expect(el.querySelectorAll(".model-selection-default")).toHaveLength(1);

        const none = await renderSelection({ query: { provider: "openai" }, selected: [MODELS[2]], onChange: vi.fn() });
        expect(none.querySelector(".model-selection-row:nth-child(3) .model-selection-default")).not.toBeNull();
    });

    it("make-default moves the default flag to that model and keeps the selection", async () => {
        const onChange = vi.fn();
        const el = await renderSelection({ query: { provider: "openai" }, selected: [MODELS[0], MODELS[2]], onChange });

        const make = el.querySelector<HTMLButtonElement>(".model-selection-row:nth-child(3) .model-selection-make-default");
        act(() => make?.click());
        expect(onChange).toHaveBeenLastCalledWith([
            { ...MODELS[0], isDefault: false },
            { ...MODELS[2], isDefault: true }
        ]);
    });

    it("adding the server's default model keeps the user's chosen default", async () => {
        const onChange = vi.fn();
        const chosen = { ...MODELS[2], isDefault: true };
        const el = await renderSelection({ query: { provider: "openai" }, selected: [chosen], onChange });

        act(() => checkboxHandlers.get("model-gpt-4.1")?.(true));
        expect(onChange).toHaveBeenLastCalledWith([chosen, { ...MODELS[0], isDefault: false }]);

        act(() => buttonByLabel(el, "llm.models_select_all")?.click());
        expect(onChange).toHaveBeenLastCalledWith([{ ...MODELS[0], isDefault: false }, MODELS[1], chosen]);
    });

    it("refreshes the stored names of selected models from the fetched list", async () => {
        const onChange = vi.fn();
        const stale = { ...MODELS[0], name: "GPT", isDefault: true };
        await renderSelection({ query: { provider: "openai" }, selected: [stale, MODELS[2]], onChange });
        expect(onChange).toHaveBeenLastCalledWith([{ ...stale, name: "GPT-4.1" }, MODELS[2]]);

        onChange.mockClear();
        await renderSelection({ query: { provider: "openai" }, selected: [MODELS[0]], onChange });
        expect(onChange).not.toHaveBeenCalled();
    });

    it("keeps the user's chosen default when the listing marks another model as default", async () => {
        const onChange = vi.fn();
        // The listing marks MODELS[0] as default; the user moved it to MODELS[2].
        const notDefault = { ...MODELS[0], isDefault: false };
        const chosen = { ...MODELS[2], name: "Old name", isDefault: true };
        await renderSelection({ query: { provider: "openai" }, selected: [notDefault, chosen], onChange });
        expect(onChange).toHaveBeenCalledOnce();
        expect(onChange).toHaveBeenCalledWith([notDefault, { ...MODELS[2], isDefault: true }]);
    });

    it("reset-to-defaults re-applies the recommended selection, dropping the rest", async () => {
        const onChange = vi.fn();
        // Start with everything selected, including the non-recommended model.
        const el = await renderSelection({ query: { provider: "openai" }, selected: MODELS, onChange });

        const reset = buttonByLabel(el, "llm.models_reset_defaults");
        act(() => reset?.click());
        expect(onChange).toHaveBeenLastCalledWith([MODELS[0], MODELS[2]]); // gpt-4o (recommended: false) dropped
    });

    it("renders an error state with the server's message verbatim when the fetch fails", async () => {
        fetchProviderModelsMock.mockRejectedValue(new Error("See \"Google Antigravity\" in the <User Guide> & retry."));
        const el = await renderSelection({ query: { provider: "openai" }, selected: [], onChange: vi.fn() });
        expect(el.textContent).toContain("Could not load models: See \"Google Antigravity\" in the <User Guide> & retry.");
    });

    it("renders an empty state when the provider returns no models", async () => {
        fetchProviderModelsMock.mockResolvedValue([]);
        const el = await renderSelection({ query: { provider: "openai" }, selected: [], onChange: vi.fn() });
        expect(el.textContent).toContain("llm.models_none_available");
    });

    it("shows the provider's setup guidance when listing fails or comes back empty", async () => {
        // The failure state is where a self-hosted user needs instructions, so
        // the caller's checklist rides along with both non-happy paths.
        const troubleshooting = <span>check the server</span>;

        fetchProviderModelsMock.mockRejectedValue(new Error("ECONNREFUSED"));
        const failed = await renderSelection({ query: { provider: "ollama" }, selected: [], onChange: vi.fn(), troubleshooting });
        expect(failed.textContent).toContain("check the server");

        render(null, failed);
        fetchProviderModelsMock.mockResolvedValue([]);
        const empty = await renderSelection({ query: { provider: "ollama" }, selected: [], onChange: vi.fn(), troubleshooting });
        expect(empty.textContent).toContain("check the server");
    });

    it("lists the models again on Retry, after a failure as after an empty listing", async () => {
        fetchProviderModelsMock.mockRejectedValueOnce(new Error("ECONNREFUSED")).mockResolvedValueOnce([]).mockResolvedValueOnce(MODELS);
        const el = await renderSelection({ query: { provider: "ollama" }, selected: [], onChange: vi.fn() });
        expect(el.textContent).toContain("ECONNREFUSED");

        const retry = buttonByLabel(el, "llm.retry");
        expect(retry).toBeDefined();
        await act(async () => retry?.click());
        await act(async () => {});
        expect(el.textContent).toContain("llm.models_none_available");

        await act(async () => buttonByLabel(el, "llm.retry")?.click());
        await act(async () => {});
        expect(fetchProviderModelsMock).toHaveBeenCalledTimes(3);
        expect(el.querySelectorAll(".checkbox-stub")).toHaveLength(MODELS.length);
    });
});
