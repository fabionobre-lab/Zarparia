import { slide, type SlideParams, type TransitionConfig } from 'svelte/transition';

/**
 * Svelte `slide`, but safe for an element with no box.
 *
 * `slide` reads the computed height. Inside a `display: none` parent that value
 * is `auto`, so the keyframes get `NaNpx` and the browser logs
 * `Invalid keyframe value for property height`. When the element has no box,
 * this returns an empty transition instead.
 */
export function safeSlide(node: Element, params?: SlideParams): TransitionConfig {
	if (node instanceof HTMLElement && node.offsetHeight === 0) return { duration: 0 };
	return slide(node, params);
}
