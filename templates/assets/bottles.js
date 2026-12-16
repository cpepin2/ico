// The shelf: set how full each open bottle is and the little sheet recalculates, using the workbook's own math.
{
  const money = v => '$' + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const BASE = 314, HEIGHT = 318;
  const read = b => Number(b.getAttribute('aria-valuenow'));

  const totals = () => {
    let sum = 0, items = 0;
    for (const r of document.querySelectorAll('tbody tr')) {
      const onHand = Number(r.dataset.full) + read(document.getElementById('b-' + r.id.slice(2)));
      const value = onHand * Number(r.dataset.cost);
      // order is par minus on hand, rounded to the nearest whole bottle, never below zero
      const order = Math.max(0, Math.floor(Number((r.dataset.par - onHand).toFixed(2)) + 0.5));
      r.querySelector('.val').textContent = money(value);
      const o = r.querySelector('.ord');
      o.textContent = order || '-';
      o.classList.toggle('flag', order > 0);
      sum += value; items += order > 0 ? 1 : 0;
    }
    document.getElementById('total').textContent = money(sum);
    document.getElementById('items').textContent = items;
  };

  const set = (b, level) => {
    level = Math.min(1, Math.max(0, Math.round(level * 10) / 10));
    const row = document.getElementById('r-' + b.id.slice(2));
    b.setAttribute('aria-valuenow', level);
    b.setAttribute('aria-valuetext', level + ' of a bottle');
    b.querySelector('.liquid').style.y = (BASE - level * (BASE - b.dataset.top)) + 'px';
    b.querySelector('.tag').textContent = level.toFixed(1);
    row.querySelector('.open').textContent = level.toFixed(1);
    document.querySelector('tr.now')?.classList.remove('now');
    row.classList.add('now');
    totals();
  };

  const fromPointer = (b, e) => {
    const box = b.querySelector('svg').getBoundingClientRect();
    const y = (e.clientY - box.top) / box.height * HEIGHT;
    set(b, (BASE - y) / (BASE - b.dataset.top));
  };

  for (const b of document.querySelectorAll('.bottle')) {
    b.addEventListener('click', e => fromPointer(b, e));
    // dragging is for a mouse only, so a finger can still scroll the page past the shelf
    b.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' && e.buttons === 1) fromPointer(b, e); });
    b.addEventListener('keydown', e => {
      const step = { ArrowUp: .1, ArrowRight: .1, ArrowDown: -.1, ArrowLeft: -.1 }[e.key];
      if (step) set(b, read(b) + step);
      else if (e.key === 'Home') set(b, 0);
      else if (e.key === 'End') set(b, 1);
      else return;
      e.preventDefault();
    });
  }
}
