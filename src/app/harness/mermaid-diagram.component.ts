import { Component, ElementRef, inject, Input, OnChanges } from '@angular/core';

let nextId = 0;

/** Renders a Mermaid definition; re-renders when the definition string changes. */
@Component({
  selector: 'app-mermaid-diagram',
  standalone: true,
  template: '',
  styles: ':host { display: block; overflow-x: auto; }',
})
export class MermaidDiagramComponent implements OnChanges {
  @Input({ required: true }) definition!: string;

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);

  async ngOnChanges(): Promise<void> {
    // Lazy import keeps Mermaid out of the initial bundle.
    const { default: mermaid } = await import('mermaid');
    mermaid.initialize({ startOnLoad: false, theme: 'dark' });
    const { svg } = await mermaid.render(`mermaid-${nextId++}`, this.definition);
    // Set directly: Angular's [innerHTML] sanitizer strips SVG styles.
    this.host.nativeElement.innerHTML = svg;
  }
}
