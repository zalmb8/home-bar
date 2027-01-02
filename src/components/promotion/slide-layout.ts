/**
 * Fits a rendered TV slide to its panel (issue #117). How text wraps depends on the fonts of the display, so this
 * measures instead of guessing: it steps the clamps down until the comment and the QR card are whole.
 *
 * Only inline styles and `hidden` flags are set, and every call starts by resetting them. React sets neither on
 * these elements, except the constant `hidden` on the `+N more` item, which is managed here from then on.
 * Elements are found by `data-fit`.
 */
export function fitSlide(slide: HTMLElement): void {
  const find = (part: string) => slide.querySelector<HTMLElement>(`[data-fit="${part}"]`);
  const info = find("info");
  const name = find("name");
  const badges = find("badges");
  const more = find("more");
  const qr = find("qr");
  if (!info || !name || !badges || !more || !qr) return;
  const description = find("description");
  const quote = find("quote");
  const comment = find("comment");

  name.style.fontSize = "";
  if (description) {
    description.hidden = false;
    description.style.webkitLineClamp = "";
  }
  if (quote) quote.style.webkitLineClamp = "";

  let badgeRows = 3;
  fitBadges(badges, more, badgeRows);

  const overflows = () => {
    const floor = info.getBoundingClientRect().bottom - parseFloat(getComputedStyle(info).paddingBottom);
    if (qr.getBoundingClientRect().bottom > floor + 0.5) return true;
    if (!comment) return false;
    const bottom = comment.getBoundingClientRect().bottom;
    return bottom > floor + 0.5 || bottom > comment.parentElement!.getBoundingClientRect().bottom + 0.5;
  };
  const lines = (element: HTMLElement | null) =>
    element && !element.hidden ? Number(getComputedStyle(element).webkitLineClamp) || 0 : 0;

  const full = [quote, description].map((element) => [element, lines(element)] as const);
  const nameSize = parseFloat(getComputedStyle(name).fontSize);
  let nameScale = 1;
  // Every pass takes something away, so this ends.
  while (overflows()) {
    const descriptionLines = lines(description);
    const quoteLines = lines(quote);
    const longest = Math.max(descriptionLines, quoteLines);
    if (longest > 1) {
      // The longer of the two gives up a line first, the description on a tie.
      const target = descriptionLines === longest ? description! : quote!;
      target.style.webkitLineClamp = String(longest - 1);
    } else if (badgeRows > 2) {
      // A row of badges goes before the name shrinks: the name is read from across the room.
      fitBadges(badges, more, --badgeRows);
    } else if (nameScale > 0.85) {
      nameScale -= 0.1;
      name.style.fontSize = `${nameSize * nameScale}px`;
    } else if (badgeRows > 1) {
      fitBadges(badges, more, --badgeRows);
    } else if (description && !description.hidden) {
      description.hidden = true;
    } else {
      break;
    }
  }

  // A later step can free more room than was needed, and a comment beside a taller QR card never needed to give
  // way, so lines that fit after all come back.
  for (const [element, most] of full) {
    if (!element || element.hidden) continue;
    for (let count = lines(element); count < most; count += 1) {
      element.style.webkitLineClamp = String(count + 1);
      if (overflows()) {
        element.style.webkitLineClamp = String(count);
        break;
      }
    }
  }
}

/** Shows as many whole badges as fit in `rows` rows, and counts the rest in the `+N more` pill. */
function fitBadges(list: HTMLElement, more: HTMLElement, rows: number): void {
  const badges = [...list.children].filter((child): child is HTMLElement => child !== more && child instanceof HTMLElement);
  for (const badge of badges) badge.hidden = false;
  more.hidden = true;

  const total = Number(list.dataset.total);
  const rowCount = () =>
    new Set(
      [...badges, more].filter((item) => !item.hidden).map((item) => Math.round(item.getBoundingClientRect().top)),
    ).size;
  for (let shown = badges.length; rowCount() > rows && shown > 0; ) {
    badges[--shown]!.hidden = true;
    more.textContent = `+${total - shown} more`;
    more.hidden = false;
  }
}
