import { describe, expect, it } from 'vitest'
import { adEngagement, combinedCount } from './post-stats'

/**
 * Bug (reported with screenshots, 2026-11-29): a boosted reel showed 139
 * likes / 2 comments in the CRM while Instagram showed 154 / 3. Meta's
 * like_count and comments_count leave out likes and comments on the
 * promoted copy of the post; Instagram's app shows the total. The total
 * fields (total_like_count, total_comments_count) exist only with Facebook
 * Login, so for Instagram Login the ad's own numbers are added.
 */

describe('adEngagement', () => {
  it('reads likes and comments from the ad insights actions', () => {
    expect(adEngagement([
      { action_type: 'post_reaction', value: '15' },
      { action_type: 'comment', value: '1' },
      { action_type: 'post', value: '4' },
      { action_type: 'link_click', value: '30' },
    ])).toEqual({ likes: 15, comments: 1 })
  })
  it('no actions: unknown, not 0', () => {
    expect(adEngagement(undefined)).toEqual({ likes: null, comments: null })
    expect(adEngagement([{ action_type: 'post_reaction', value: 'x' }])).toEqual({ likes: null, comments: null })
  })
})

describe('combinedCount', () => {
  it('a total from Meta (Facebook Login) wins and nothing is added twice', () => {
    expect(combinedCount({ organic: 139, total: 154, fromAd: 15 })).toEqual({ value: 154, fromAd: null })
  })
  it('Instagram Login: organic + the ad\'s own likes, and how many came from the ad', () => {
    expect(combinedCount({ organic: 139, total: null, fromAd: 15 })).toEqual({ value: 154, fromAd: 15 })
  })
  it('not boosted: the organic number as before', () => {
    expect(combinedCount({ organic: 139, total: null, fromAd: null })).toEqual({ value: 139, fromAd: null })
  })
  it('hidden like count stays unknown, never a made-up number', () => {
    expect(combinedCount({ organic: null, total: null, fromAd: 15 })).toEqual({ value: null, fromAd: null })
  })
})
