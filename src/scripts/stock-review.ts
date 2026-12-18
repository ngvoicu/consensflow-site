import { after, before, inputs } from "../core/stock-example.ts";

const picker = document.querySelector<HTMLSelectElement>("#stock-input");
const result = document.querySelector<HTMLOutputElement>("#stock-result");
if (picker && result) {
  function show(input: HTMLSelectElement, output: HTMLOutputElement) {
    const n = inputs[input.selectedIndex];
    const value = after(n);
    output.value = `Before → ${before(n)}   ·   After → ${value === "" ? "blank" : value}`;
  }
  picker.addEventListener("change", () => show(picker, result));
  show(picker, result);
  picker.parentElement!.hidden = false;
}
