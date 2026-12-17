import type { RadarOverlayIndicator } from '../scene/radar-scene.js';

interface PooledPinNode {
  button: HTMLButtonElement;
  iconSlot: HTMLElement;
  codeSlot: HTMLElement;
  metaSlot: HTMLElement;
  lastSignature: string;
  currentIndicator: RadarOverlayIndicator | null;
}

const SIGNAL_BAR_SVG =
  '<svg viewBox="0 0 4 12" width="4" height="12" aria-hidden="true" class="pin-signal-svg"><rect x="0.5" y="0.5" width="3" height="11" rx="1.5" fill="currentColor" /></svg>';

const HOTSPOT_ICON_SVG =
  '<svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true" class="pin-signal-svg"><path d="M7 1.6L12.6 11.4H1.4L7 1.6Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" /><path d="M7 5.2V8.2M7 10.1H7.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>';

export class RadarIndicatorOverlay {
  private activeNodes = new Map<string, PooledPinNode>();
  private freePool: PooledPinNode[] = [];
  private onPick: (indicator: RadarOverlayIndicator) => void;

  constructor(
    private container: HTMLElement,
    onPick: (indicator: RadarOverlayIndicator) => void,
  ) {
    this.onPick = onPick;
    this.container.addEventListener('click', this.handleClick);
  }

  private handleClick = (event: MouseEvent): void => {
    const targetButton = (event.target as HTMLElement).closest<HTMLButtonElement>('.radar-pin');
    if (!targetButton) return;
    const indicatorId = targetButton.dataset.indicatorId;
    if (!indicatorId) return;
    const node = this.activeNodes.get(indicatorId);
    if (node?.currentIndicator) {
      event.stopPropagation();
      this.onPick(node.currentIndicator);
    }
  };

  private createNode(): PooledPinNode {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'radar-pin';
    button.hidden = true;

    const pill = document.createElement('span');
    pill.className = 'radar-pin-pill';

    const iconSlot = document.createElement('span');
    iconSlot.className = 'radar-pin-icon';

    const codeSlot = document.createElement('span');
    codeSlot.className = 'radar-pin-code';

    const metaSlot = document.createElement('span');
    metaSlot.className = 'radar-pin-meta';

    const stem = document.createElement('span');
    stem.className = 'radar-pin-stem';
    stem.setAttribute('aria-hidden', 'true');

    pill.appendChild(iconSlot);
    pill.appendChild(codeSlot);
    pill.appendChild(metaSlot);
    button.appendChild(pill);
    button.appendChild(stem);
    this.container.appendChild(button);

    return {
      button,
      iconSlot,
      codeSlot,
      metaSlot,
      lastSignature: '',
      currentIndicator: null,
    };
  }

  private acquireNode(indicatorId: string): PooledPinNode {
    const existing = this.activeNodes.get(indicatorId);
    if (existing) return existing;
    const node = this.freePool.pop() ?? this.createNode();
    node.button.dataset.indicatorId = indicatorId;
    node.button.hidden = false;
    this.activeNodes.set(indicatorId, node);
    return node;
  }

  update(indicators: readonly RadarOverlayIndicator[]): void {
    const nextIds = new Set<string>();
    for (const indicator of indicators) {
      nextIds.add(indicator.id);
    }

    // Recycle pins that are no longer visible
    for (const [id, node] of this.activeNodes.entries()) {
      if (!nextIds.has(id)) {
        node.button.hidden = true;
        node.button.style.transform = '';
        delete node.button.dataset.indicatorId;
        node.currentIndicator = null;
        this.activeNodes.delete(id);
        this.freePool.push(node);
      }
    }

    // Update positions and labels in-place with zero DOM churn
    for (const indicator of indicators) {
      const node = this.acquireNode(indicator.id);
      node.currentIndicator = indicator;

      const snappedX = Math.round(indicator.x * 2) * 0.5;
      const snappedY = Math.round(indicator.y * 2) * 0.5;
      node.button.style.transform = `translate3d(${snappedX}px, ${snappedY}px, 0) translate(-50%, -100%)`;

      let signature = '';
      if (indicator.kind === 'bus') {
        signature = `bus|${indicator.routeNo}|${indicator.severity}|${indicator.selected ? 1 : 0}|${indicator.showSpeed ? indicator.speedKmh : ''}`;
        if (node.lastSignature !== signature) {
          node.lastSignature = signature;
          node.button.className = `radar-pin is-bus is-${indicator.severity}${indicator.selected ? ' is-selected' : ''}`;
          node.button.setAttribute('aria-label', `Bus route ${indicator.routeNo}, speed ${indicator.speedKmh} km/h`);
          if (node.iconSlot.innerHTML !== SIGNAL_BAR_SVG) {
            node.iconSlot.innerHTML = SIGNAL_BAR_SVG;
          }
          node.codeSlot.textContent = indicator.routeNo;
          node.metaSlot.textContent = indicator.showSpeed ? `${indicator.speedKmh}` : '';
          node.metaSlot.hidden = !indicator.showSpeed;
        }
      } else if (indicator.kind === 'metro') {
        signature = `metro|${indicator.code}|${indicator.speedKmh}|${indicator.selected ? 1 : 0}`;
        if (node.lastSignature !== signature) {
          node.lastSignature = signature;
          node.button.className = `radar-pin is-metro${indicator.selected ? ' is-selected' : ''}`;
          node.button.setAttribute('aria-label', `Metro Line 1 train, speed ${indicator.speedKmh} km/h`);
          if (node.iconSlot.innerHTML !== SIGNAL_BAR_SVG) {
            node.iconSlot.innerHTML = SIGNAL_BAR_SVG;
          }
          node.codeSlot.textContent = indicator.code;
          node.metaSlot.textContent = `${indicator.speedKmh} km/h`;
          node.metaSlot.hidden = false;
        }
      } else {
        const hotspot = indicator.hotspot;
        signature = `hotspot|${hotspot.severity}|${hotspot.avgSpeedKmh}|${hotspot.label}|${indicator.selected ? 1 : 0}`;
        if (node.lastSignature !== signature) {
          node.lastSignature = signature;
          node.button.className = `radar-pin is-hotspot is-${hotspot.severity}${indicator.selected ? ' is-selected' : ''}`;
          node.button.setAttribute(
            'aria-label',
            `Traffic congestion hotspot at ${hotspot.label}, average ${hotspot.avgSpeedKmh} km/h`,
          );
          if (node.iconSlot.innerHTML !== HOTSPOT_ICON_SVG) {
            node.iconSlot.innerHTML = HOTSPOT_ICON_SVG;
          }
          node.codeSlot.textContent = `${hotspot.avgSpeedKmh} km/h`;
          node.metaSlot.textContent = hotspot.label;
          node.metaSlot.hidden = false;
        }
      }
    }
  }

  dispose(): void {
    this.container.removeEventListener('click', this.handleClick);
    this.container.innerHTML = '';
    this.activeNodes.clear();
    this.freePool = [];
  }
}
