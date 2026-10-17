export const mobileTour = () => innerWidth <= 760;

export function visibleTarget(selector) {
  if (!selector) return null;
  return (
    [...document.querySelectorAll(selector)].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width && rect.height && getComputedStyle(element).visibility !== 'hidden';
    }) || null
  );
}

function box(element, left, top, width, height) {
  Object.assign(element.style, {
    left: `${left}px`,
    top: `${top}px`,
    width: `${Math.max(0, width)}px`,
    height: `${Math.max(0, height)}px`,
  });
}

export function positionOnboarding(root, target) {
  const width = innerWidth,
    height = innerHeight;
  const rect = target?.getBoundingClientRect();
  const left = Math.max(4, Math.min(width - 4, (rect?.left ?? width / 2) - 6));
  const top = Math.max(4, Math.min(height - 4, (rect?.top ?? height / 2) - 6));
  const right = Math.max(left, Math.min(width - 4, (rect?.right ?? width / 2) + 6));
  const bottom = Math.max(top, Math.min(height - 4, (rect?.bottom ?? height / 2) + 6));
  box(root.querySelector('[data-shade="top"]'), 0, 0, width, top);
  box(root.querySelector('[data-shade="left"]'), 0, top, left, bottom - top);
  box(root.querySelector('[data-shade="right"]'), right, top, width - right, bottom - top);
  box(root.querySelector('[data-shade="bottom"]'), 0, bottom, width, height - bottom);
  box(root.querySelector('.onboarding-spotlight'), left, top, right - left, bottom - top);
  const card = root.querySelector('.onboarding-card');
  const cardWidth = Math.min(360, width - 24);
  card.style.width = `${cardWidth}px`;
  const cardHeight = card.getBoundingClientRect().height;
  let x, y, placement;
  if (width - right > cardWidth + 24) {
    x = right + 16;
    y = Math.max(12, Math.min(top, height - cardHeight - 12));
    placement = 'right';
  } else if (left > cardWidth + 24) {
    x = left - cardWidth - 16;
    y = Math.max(12, Math.min(top, height - cardHeight - 12));
    placement = 'left';
  } else {
    x = Math.max(12, Math.min(left, width - cardWidth - 12));
    const above = top - cardHeight - 16;
    if (above >= 12 && height - bottom < cardHeight + 24) {
      y = above;
      placement = 'above';
    } else {
      y = Math.min(bottom + 16, height - cardHeight - 12);
      placement = 'below';
    }
  }
  card.style.left = `${x}px`;
  card.style.top = `${Math.max(12, y)}px`;
  card.dataset.placement = placement;
}
