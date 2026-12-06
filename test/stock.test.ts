// Standard product photos: simple product shots come first, video stills and scenes go last
import { describe, expect, it } from 'vitest';
import { cleanFirst, rankStock, scoreStock } from '../src/lib/stock';

const hit = (img: string, w: number, h: number, title = '', page = 'https://www.rei.com/product/1') => ({ title, url: page, properties: { url: img, width: w, height: h }, thumbnail: { src: 'https://imgs.search.brave.com/t/' + encodeURIComponent(img) } });

describe('scoring', () => {
  it('a 16:9 video still from a good store ranks under a square product shot from the same store', () => {
    const still = hit('https://www.rei.com/media/video/half-dome-poster.jpg', 1280, 720, 'REI Co-op Half Dome 2 Tent video');
    const shot = hit('https://www.rei.com/media/half-dome-2.jpg', 1000, 1000, 'REI Co-op Half Dome 2 Tent');
    expect(scoreStock(shot)).toBeGreaterThan(scoreStock(still));
    expect(rankStock([still, shot])[0].src).toBe('https://www.rei.com/media/half-dome-2.jpg');
  });
  it('review and how-to pictures are marked down; social and stock-art sites drop out', () => {
    expect(scoreStock(hit('https://x.example.com/a.jpg', 800, 800, 'Tent review: a weekend at the campsite', 'https://x.example.com/review'))).toBeLessThan(scoreStock(hit('https://x.example.com/b.jpg', 800, 800, 'Tent', 'https://x.example.com/p')));
    expect(rankStock([hit('https://i.pinimg.com/a.jpg', 800, 800, 'Tent', 'https://www.pinterest.com/pin/1')])).toEqual([]);
  });
});

describe('the AI look', () => {
  const hits = ['a', 'b', 'c', 'd', 'e', 'f'].map((n, i) => ({ src: `https://s/${n}.jpg`, thumb: `https://t/${n}.jpg`, s: 10 - i }));
  it('simple product shots move to the front in their own order; the rest follow', () => {
    expect(cleanFirst(hits, [3, 1]).map(h => h.src)).toEqual(['https://s/b.jpg', 'https://s/d.jpg', 'https://s/a.jpg', 'https://s/c.jpg']);
  });
  it('no answer, or nonsense numbers: the scored order stands', () => {
    expect(cleanFirst(hits, null).map(h => h.src)).toEqual(['https://s/a.jpg', 'https://s/b.jpg', 'https://s/c.jpg', 'https://s/d.jpg']);
    expect(cleanFirst(hits, [99, -1, 1.5]).map(h => h.src)[0]).toBe('https://s/a.jpg');
  });
});
