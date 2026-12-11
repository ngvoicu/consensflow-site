// Opens a page screenshot at full size in the one shared <dialog> (src/components/Lightbox.astro).
// Without this script, below 48rem, and on a modified or middle click, the link around a screenshot opens the same
// file in the browser, where a phone's own pinch-zoom works. Esc, the focus trap and the return of focus are the
// dialog's own; scroll lock, the two zoom sizes and the fade are CSS driven by `data-zoomed`.
const dialog = document.querySelector<HTMLDialogElement>("dialog.lightbox");
const stage = dialog?.querySelector<HTMLElement>(".lightbox-stage");
const source = stage?.querySelector("source");
const full = stage?.querySelector("img");
const caption = dialog?.querySelector<HTMLElement>("[data-lightbox-caption]");
const wide = window.matchMedia("(min-width: 48rem)");

if (dialog && stage && source && full && caption) {
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[data-zoom]");
    const thumb = link?.querySelector("img");
    if (!link || !thumb || !wide.matches) return;
    event.preventDefault();
    source.srcset = link.href;
    full.src = link.dataset.zoomWebp ?? thumb.src;
    full.alt = caption.textContent = thumb.alt;
    dialog.dataset.zoomed = "false";
    // Safari does not focus a link on click: focus it, so closing the dialog returns there in every browser.
    link.focus({ preventScroll: true });
    dialog.showModal();
  });

  // A press that starts on the caption, a button or the stage's scrollbar and ends beside the picture is still
  // delivered to the dialog as a click. Only a click that also began on the backdrop closes.
  let pressed: EventTarget | null = null;
  dialog.addEventListener("pointerdown", (event) => {
    pressed = event.target;
  });

  dialog.addEventListener("click", (event) => {
    const target = event.target as Element;
    if ((target === dialog && pressed === dialog) || target.closest("[data-lightbox-close]")) {
      dialog.close();
    } else if (target === full || target.closest("[data-lightbox-zoom]")) {
      const box = full.getBoundingClientRect();
      const zoomed = dialog.dataset.zoomed !== "true";
      dialog.dataset.zoomed = String(zoomed);
      // A click on the picture zooms into the spot that was clicked; the button starts at the top left.
      if (zoomed && target === full) {
        stage.scrollTo(
          ((event.clientX - box.left) / box.width) * stage.scrollWidth - stage.clientWidth / 2,
          ((event.clientY - box.top) / box.height) * stage.scrollHeight - stage.clientHeight / 2,
        );
      }
    }
  });

  dialog.addEventListener("close", () => {
    dialog.dataset.zoomed = "false";
    source.removeAttribute("srcset");
    full.removeAttribute("src");
  });
}
