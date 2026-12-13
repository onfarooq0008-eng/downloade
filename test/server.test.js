'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');

const {
  server,
  extractTikTokUrl,
  parseStatusMessage,
  pickVideoUrl,
  pickVideoUrls,
  mediaProxy,
  collectImages,
  extensionFromUrl,
  sanitizeFilename,
  isAllowedMediaHost,
  isPinterestCdnHost,
  isAllowedMediaType,
  contentDisposition,
  extractPinterestUrl,
  extractPinId,
  parsePinterestPin,
  parsePinterestState,
  hasPinterestStatePin,
  pickPinterestVideoUrl,
  isPinterestHost,
  pinterestHasMedia,
  buildZip,
  isFacebookHost,
  isFacebookCdnHost,
  extractFacebookUrl,
  extractFacebookId,
  parseFacebookVideoSources,
  parseFacebookMetadata,
  mapFacebookMedia,
  isThreadsHost,
  isThreadsCdnHost,
  extractThreadsUrl,
  extractThreadsCode,
  parseThreadsPage,
  mapThreadsMedia,
  isInstagramHost,
  extractInstagramUrl,
  extractInstagramCode,
  parseInstagramEmbed,
  isInstagramBlockedPage,
  mapInstagramMedia,
  shouldTrustProxy,
  isKoyebHosted,
  resolvePublicOrigin,
  mapYtDlpInfo,
  pickYtDlpVideo,
  pickYtDlpAudio,
  isDirectYtDlpFormat,
  isAllowedYtDlpMediaUrl,
  isVkHost,
  extractVkUrl,
  normalizeVkVideoId,
  parseVkMetadata,
  mapVkVideo,
  parseVideoSeconds,
  isVimeoHost,
  isVimeoCdnHost,
  extractVimeoUrl,
  extractVimeoId,
  extractVimeoHash,
  vimeoRenditions,
  mapVimeoVideo,
  isDailymotionHost,
  isDailymotionCdnHost,
  extractDailymotionUrl,
  extractDailymotionId,
  parseDailymotionMaster,
  parseDailymotionVariant,
  pickDailymotionVariant,
  mapDailymotionVideo,
  isVkCdnHost,
  normalizeAdsenseClient,
  buildAdsTxt,
  buildRobotsTxt,
  buildSitemap,
} = require('../server.js');

/* ------------------------------------------------------------------ */
/* URL extraction                                                      */
/* ------------------------------------------------------------------ */

test('extractTikTokUrl accepts TikTok links and upgrades to https', () => {
  const url = extractTikTokUrl(
    'https://www.tiktok.com/@user/video/123456789?is_from_webapp=1#fragment'
  );
  assert.ok(url);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.hash, '');
  assert.match(url.href, /tiktok\.com\/@user\/video\/123456789/);

  const short = extractTikTokUrl('http://vm.tiktok.com/ZMabc123/');
  assert.ok(short);
  assert.equal(short.protocol, 'https:');

  const mobile = extractTikTokUrl('https://m.tiktok.com/v/123456789.html');
  assert.ok(mobile);
});

test('extractTikTokUrl pulls the link out of share text', () => {
  const url = extractTikTokUrl(
    'Check this out! https://www.tiktok.com/@user/video/123456789.'
  );
  assert.ok(url);
  assert.equal(url.href, 'https://www.tiktok.com/@user/video/123456789/');
});

test('extractTikTokUrl rejects non-TikTok and non-http inputs', () => {
  assert.equal(extractTikTokUrl('https://example.com/@user/video/123456789'), null);
  assert.equal(extractTikTokUrl('https://eviltiktok.com/x'), null);
  assert.equal(extractTikTokUrl('https://tiktok.com.evil.com/x'), null);
  assert.equal(extractTikTokUrl('ftp://www.tiktok.com/x'), null);
  assert.equal(extractTikTokUrl('not a link'), null);
  assert.equal(extractTikTokUrl(''), null);
  assert.equal(extractTikTokUrl(undefined), null);
});

/* ------------------------------------------------------------------ */
/* Filenames                                                           */
/* ------------------------------------------------------------------ */

test('sanitizeFilename removes illegal and control characters', () => {
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'abcdefghij');
  assert.equal(sanitizeFilename('  name\u0000\n\t file '), 'name file');
  assert.equal(sanitizeFilename('...secret.mp4'), 'secret.mp4');
  assert.equal(sanitizeFilename(''), 'tiktok-download');
  assert.equal(sanitizeFilename(null), 'tiktok-download');
  assert.equal(sanitizeFilename('x'.repeat(200)).length, 90);
});

test('contentDisposition is RFC 5987 safe and cannot inject headers', () => {
  const plain = contentDisposition('video.mp4');
  assert.match(plain, /^attachment; filename="video\.mp4"/);
  assert.match(plain, /filename\*=UTF-8''video\.mp4$/);

  const hostile = contentDisposition('a"b\r\nX-Injected: yes.mp4');
  assert.ok(!hostile.includes('\r'));
  assert.ok(!hostile.includes('\n'));
  assert.ok(!hostile.includes('X-Injected: yes"'));

  const unicode = contentDisposition('vídeo.mp4');
  assert.match(unicode, /filename\*=UTF-8''v%C3%ADdeo\.mp4$/);
});

/* ------------------------------------------------------------------ */
/* Media host and content-type allow-lists                             */
/* ------------------------------------------------------------------ */

test('isAllowedMediaHost accepts TikTok CDNs and rejects look-alikes', () => {
  assert.equal(isAllowedMediaHost('v16m.tiktokcdn-us.com'), true);
  assert.equal(isAllowedMediaHost('tiktokcdn.com'), true);
  assert.equal(isAllowedMediaHost('www.tikwm.com'), true);
  assert.equal(isAllowedMediaHost('v16-webapp-prime.tiktok.com'), true);
  assert.equal(isAllowedMediaHost('i.pinimg.com'), true);
  assert.equal(isAllowedMediaHost('v1.pinimg.com'), true);
  assert.equal(isAllowedMediaHost('s.pinimg.com'), true);
  assert.equal(isAllowedMediaHost('scontent.cdninstagram.com'), true);
  assert.equal(isAllowedMediaHost('video.ffjr1-4.fna.fbcdn.net'), true);
  assert.equal(isPinterestCdnHost('i.pinimg.com'), true);
  assert.equal(isPinterestCdnHost('v1.pinimg.com'), true);
  assert.equal(isPinterestCdnHost('pinimg.com.evil.com'), false);
  assert.equal(isPinterestCdnHost('www.tiktok.com'), false);

  assert.equal(isAllowedMediaHost('eviltiktokcdn.com'), false);
  assert.equal(isAllowedMediaHost('tiktokcdn.com.evil.com'), false);
  assert.equal(isAllowedMediaHost('pinimg.com.evil.com'), false);
  assert.equal(isAllowedMediaHost('cdninstagram.com.evil.com'), false);
  assert.equal(isAllowedMediaHost('www.tikwm.com.'), false);
  assert.equal(isAllowedMediaHost('example.com'), false);
  assert.equal(isAllowedMediaHost(''), false);
});

test('isAllowedMediaType relays media but blocks active content', () => {
  assert.equal(isAllowedMediaType('video/mp4'), true);
  assert.equal(isAllowedMediaType('video/mp4; charset=UTF-8'), true);
  assert.equal(isAllowedMediaType('audio/mpeg'), true);
  assert.equal(isAllowedMediaType('image/webp'), true);
  assert.equal(isAllowedMediaType('application/octet-stream'), true);
  assert.equal(isAllowedMediaType(''), true);

  assert.equal(isAllowedMediaType('text/html; charset=utf-8'), false);
  assert.equal(isAllowedMediaType('application/json'), false);
  assert.equal(isAllowedMediaType('image/svg+xml'), false);
  assert.equal(isAllowedMediaType('application/xhtml+xml'), false);
});

/* ------------------------------------------------------------------ */
/* Item parsing                                                        */
/* ------------------------------------------------------------------ */

test('pickVideoUrl chooses the highest resolution clean stream', () => {
  const video = {
    downloadAddr: 'https://cdn.example/download.mp4',
    bitrateInfo: [
      { PlayAddr: { Width: 720, Height: 1280, UrlList: ['https://cdn.example/720.mp4'] } },
      { PlayAddr: { Width: 1080, Height: 1920, UrlList: ['https://cdn.example/1080.mp4'] } },
    ],
    playAddr: 'https://cdn.example/play.mp4',
    width: 540,
    height: 960,
  };
  assert.equal(pickVideoUrl(video), 'https://cdn.example/1080.mp4');
});

test('pickVideoUrl skips watermarked and download URLs', () => {
  const watermarked = {
    bitrateInfo: [
      {
        PlayAddr: {
          Width: 1080,
          Height: 1920,
          UrlList: ['https://cdn.example/1080.mp4?watermark=1'],
        },
      },
    ],
    playAddr: 'https://cdn.example/play.mp4',
  };
  assert.equal(pickVideoUrl(watermarked), 'https://cdn.example/play.mp4');

  assert.equal(pickVideoUrl({}), null);
});

test('pickVideoUrls returns ranked fallbacks and mediaProxy deprioritizes webapp-prime', () => {
  const video = {
    bitrateInfo: [
      {
        PlayAddr: {
          Width: 1080,
          Height: 1920,
          UrlList: [
            'https://v16-webapp-prime.tiktok.com/video/a.mp4',
            'https://v19.tiktokcdn-us.com/video/a.mp4',
            'https://v19.tiktokcdn-us.com/video/a.mp4',
          ],
        },
      },
    ],
    playAddr: 'https://v16-webapp-prime.tiktok.com/video/b.mp4',
    width: 1080,
    height: 1920,
  };
  const urls = pickVideoUrls(video);
  assert.equal(urls.length, 3);
  assert.equal(new Set(urls).size, 3);

  const proxy = mediaProxy(urls);
  assert.ok(proxy.startsWith('/api/media?u='));
  const params = new URLSearchParams(proxy.split('?')[1]);
  const primary = decodeURIComponent(params.get('u'));
  assert.equal(primary, 'https://v19.tiktokcdn-us.com/video/a.mp4');
  const alts = decodeURIComponent(params.get('alt') || '').split('\n');
  assert.ok(alts.includes('https://v16-webapp-prime.tiktok.com/video/a.mp4'));
  assert.ok(alts.includes('https://v16-webapp-prime.tiktok.com/video/b.mp4'));
});

test('collectImages returns the largest URL for each image', () => {
  const item = {
    imagePost: {
      images: [
        { imageURL: { urlList: ['https://cdn.example/small.jpg', 'https://cdn.example/big.jpg'] } },
        { imageURL: { urlList: ['https://cdn.example/only.jpg'] } },
      ],
    },
  };
  assert.deepEqual(collectImages(item), [
    'https://cdn.example/big.jpg',
    'https://cdn.example/only.jpg',
  ]);
  assert.deepEqual(collectImages({}), []);
  assert.deepEqual(collectImages({ imagePost: { images: 'nope' } }), []);
});

test('extensionFromUrl prefers the path, then the mime_type parameter', () => {
  assert.equal(extensionFromUrl('https://cdn.example/a.mp4?x=1', '.bin'), '.mp4');
  assert.equal(
    extensionFromUrl('https://cdn.example/a?mime_type=audio_mpeg', '.bin'),
    '.mp3'
  );
  assert.equal(extensionFromUrl('https://cdn.example/a', '.jpg'), '.jpg');
  assert.equal(extensionFromUrl('not a url', '.bin'), '.bin');
});

test('parseStatusMessage handles numeric and string status codes', () => {
  const htmlFor = (detail) =>
    '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' +
    JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': detail } }) +
    '</script>';

  assert.equal(parseStatusMessage(htmlFor({ statusCode: 0 })), null);
  assert.equal(parseStatusMessage(htmlFor({ statusCode: '0' })), null);
  assert.equal(parseStatusMessage(htmlFor({})), null);
  assert.equal(parseStatusMessage('<html></html>'), null);

  assert.equal(
    parseStatusMessage(htmlFor({ statusCode: 10204, statusMsg: 'Video not found' })),
    'Video not found'
  );
  assert.equal(
    parseStatusMessage(htmlFor({ statusCode: '10204' })),
    'This video is unavailable.'
  );
});

/* ------------------------------------------------------------------ */
/* Pinterest parsing                                                   */
/* ------------------------------------------------------------------ */

function pinterestHtml(pin) {
  return (
    '<html><head>' +
    '<meta property="og:image" content="https://i.pinimg.com/736x/aa/bb/cc/aaaabbbbccccddddeeeeffff00001111.jpg">' +
    '</head><body>' +
    '<script id="__PWS_INITIAL_PROPS__" type="application/json">' +
    JSON.stringify({ initialReduxState: { pins: { [pin.id]: pin } } }) +
    '</script></body></html>'
  );
}

test('extractPinterestUrl accepts Pinterest links and rejects look-alikes', () => {
  const url = extractPinterestUrl(
    'Check this! https://www.pinterest.com/pin/620370917470656535/?utm_source=x#frag'
  );
  assert.ok(url);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.hash, '');
  assert.equal(url.hostname, 'www.pinterest.com');

  assert.ok(extractPinterestUrl('http://pin.it/AbCdEf'));
  assert.ok(extractPinterestUrl('https://jp.pinterest.com/pin/123/'));
  assert.equal(isPinterestHost('pinterest.co.uk'), true);
  assert.equal(isPinterestHost('pin.it'), true);

  assert.equal(extractPinterestUrl('https://pinterest.com.evil.com/pin/1'), null);
  assert.equal(extractPinterestUrl('https://evilpinterest.com/pin/1'), null);
  assert.equal(extractPinterestUrl('https://www.pinterest.com/someuser/'), null);
  assert.equal(extractPinterestUrl('ftp://www.pinterest.com/pin/1'), null);
  assert.equal(extractPinterestUrl('not a link'), null);

  assert.equal(extractPinId('https://www.pinterest.com/pin/620370917470656535/'), '620370917470656535');
  assert.equal(
    extractPinId('https://www.pinterest.com/pin/some-slug--620370917470656535/'),
    '620370917470656535'
  );
  assert.equal(extractPinId('https://www.pinterest.com/pin/some-slug/'), null);
});

test('parsePinterestPin reads image pins from the Redux state', () => {
  const imageUrl =
    'https://i.pinimg.com/originals/aa/bb/cc/aaaabbbbccccddddeeeeffff00001111.jpg';
  const pin = {
    id: '111',
    title: 'A test pin',
    created_at: '2020-01-02T03:04:05.000Z',
    images: {
      orig: { url: imageUrl },
      '736x': {
        url: 'https://i.pinimg.com/736x/aa/bb/cc/aaaabbbbccccddddeeeeffff00001111.jpg',
      },
    },
    pinner: {
      username: 'creator',
      full_name: 'Creator Name',
      image_medium_url:
        'https://i.pinimg.com/75x75_RS/aa/bb/cc/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
    },
    reaction_counts: { '1': 7 },
    repin_count: 9,
    comment_count: 3,
  };

  const parsed = parsePinterestPin(
    pinterestHtml(pin),
    'https://www.pinterest.com/pin/some-slug--111/'
  );
  assert.ok(parsed);
  assert.equal(parsed.pinId, '111');
  assert.equal(parsed.type, 'photos');
  assert.equal(parsed.title, 'A test pin');
  assert.equal(parsed.createdAt, Date.parse('2020-01-02T03:04:05.000Z') / 1000);
  assert.equal(parsed.author.username, 'creator');
  assert.equal(parsed.author.nickname, 'Creator Name');
  assert.equal(parsed.stats.likes, 7);
  assert.equal(parsed.stats.comments, 3);
  assert.equal(parsed.stats.shares, 9);
  assert.deepEqual(parsed.images, [imageUrl]);
});

test('parsePinterestPin prefers the highest MP4 and skips HLS', () => {
  const pin = {
    id: '222',
    title: 'A video pin',
    created_at: '2021-02-03T04:05:06.000Z',
    images: {
      orig: {
        url: 'https://i.pinimg.com/originals/dd/ee/ff/ddddeeeeffff00001111222233334444.jpg',
      },
    },
    videos: {
      video_list: {
        V_HLSV4: {
          url: 'https://v1.pinimg.com/videos/mc/hls/ddddeeeeffff00001111222233334444.m3u8',
          width: 1080,
          height: 1920,
          duration: 6000,
        },
        V_720P: {
          url: 'https://v1.pinimg.com/videos/mc/720p/ddddeeeeffff00001111222233334444.mp4',
          width: 720,
          height: 1280,
          duration: 5000,
        },
      },
    },
    pinner: { username: 'videocreator', full_name: 'Video Creator' },
  };

  const parsed = parsePinterestPin(
    pinterestHtml(pin),
    'https://www.pinterest.com/pin/222/'
  );
  assert.ok(parsed);
  assert.equal(parsed.type, 'video');
  assert.match(parsed.videoUrl, /\.mp4$/);
  assert.ok(!parsed.videoUrl.includes('.m3u8'));
  assert.equal(parsed.duration, 5);
  assert.equal(pickPinterestVideoUrl(pin, null, null), parsed.videoUrl);
});

test('parsePinterestPin flags HLS-only story videos for fallback', () => {
  const pin = {
    id: '223',
    description: 'Story video with an HLS-only SSR rendition',
    images: {
      orig: {
        url: 'https://i.pinimg.com/originals/ab/cd/ef/abcdefabcdefabcdefabcdefabcdefab.jpg',
      },
    },
    story_pin_data: {
      pages: [
        {
          video: {
            video_list: {
              V_HLSV3_MOBILE: {
                url: 'https://v1.pinimg.com/videos/iht/hls/ab/cd/ef/abcdefabcdefabcdefabcdefabcdefab.m3u8',
                width: 1080,
                height: 1920,
                duration: 60011,
              },
            },
          },
        },
      ],
    },
  };

  const parsed = parsePinterestPin(
    pinterestHtml(pin),
    'https://www.pinterest.com/pin/223/'
  );
  assert.ok(parsed);
  assert.equal(parsed.type, 'photos');
  assert.equal(parsed.videoUrl, null);
  assert.equal(parsed.hasHlsVideo, true);
  assert.equal(parsed.isVideoPin, true);
});

test('parsePinterestState ignores empty prop shells', () => {
  const html =
    '<html><body>' +
    '<script id="__PWS_INITIAL_PROPS__" type="application/json">' +
    JSON.stringify({ initialReduxState: { pins: {} } }) +
    '</script>' +
    '<script id="__PWS_DATA__" type="application/json">' +
    JSON.stringify({ initialReduxState: { pins: {} } }) +
    '</script>' +
    '</body></html>';

  assert.equal(parsePinterestState(html), null);
  assert.equal(hasPinterestStatePin(html, '444'), false);
});

test('parsePinterestPin accepts an explicit PinResource pin with story pages', () => {
  const pin = {
    id: '555',
    title: 'Story pin from resource',
    created_at: '2022-05-06T07:08:09.000Z',
    images: {
      orig: {
        url: 'https://i.pinimg.com/originals/55/55/55/55555555555555555555555555555555.jpg',
      },
    },
    pinner: { username: 'storyteller', full_name: 'Story Teller' },
    story_pin_data: {
      pages: [
        {
          image: {
            images: {
              originals: {
                url: 'https://i.pinimg.com/originals/aa/aa/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
              },
            },
          },
        },
        {
          image: {
            images: {
              originals: {
                url: 'https://i.pinimg.com/originals/bb/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg',
              },
            },
          },
        },
      ],
    },
  };
  const html =
    '<html><head>' +
    '<meta property="og:title" content="OG title">' +
    '</head><body></body></html>';

  const parsed = parsePinterestPin(
    html,
    'https://www.pinterest.com/pin/555/',
    pin
  );
  assert.ok(parsed);
  assert.equal(parsed.title, 'Story pin from resource');
  assert.equal(parsed.author.username, 'storyteller');
  assert.equal(parsed.images.length, 3);
  assert.ok(
    parsed.images.includes(
      'https://i.pinimg.com/originals/bb/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg'
    )
  );
});

test('parsePinterestPin collects carousel slots', () => {
  const pin = {
    id: '666',
    title: 'Carousel pin',
    created_at: '2021-06-07T08:09:10.000Z',
    images: {
      orig: {
        url: 'https://i.pinimg.com/originals/11/11/11/11111111111111111111111111111111.jpg',
      },
    },
    pinner: { username: 'carouseluser', full_name: 'Carousel User' },
    carousel_data: {
      carousel_slots: [
        {
          images: {
            orig: {
              url: 'https://i.pinimg.com/originals/22/22/22/22222222222222222222222222222222.jpg',
            },
          },
        },
        {
          images: {
            orig: {
              url: 'https://i.pinimg.com/originals/33/33/33/33333333333333333333333333333333.jpg',
            },
          },
        },
      ],
    },
  };

  const parsed = parsePinterestPin(
    pinterestHtml(pin),
    'https://www.pinterest.com/pin/666/'
  );
  assert.ok(parsed);
  assert.equal(parsed.type, 'photos');
  assert.equal(parsed.images.length, 4);
  assert.ok(
    parsed.images.includes(
      'https://i.pinimg.com/originals/33/33/33/33333333333333333333333333333333.jpg'
    )
  );
});

test('parsePinterestPin handles restricted widget pins with profile URLs', () => {
  const pin = {
    id: '777',
    description: 'A calm nature video &#8212; enjoy the scenery',
    images: {
      '236x': {
        url: 'https://i.pinimg.com/236x/77/77/77/77777777777777777777777777777777.jpg',
      },
    },
    pinner: {
      profile_url: 'https://www.pinterest.com/NaturesSecrets1/',
      full_name: "Nature's Secrets",
      image_small_url:
        'https://i.pinimg.com/60x60_RS/77/77/77/77777777777777777777777777777777.jpg',
    },
    repin_count: 42,
    story_pin_data: {
      pages: [
        {
          video: {
            video_list: {
              V_EXP3: {
                url: 'https://v1.pinimg.com/videos/iht/expMp4/77/77/77/77777777777777777777777777777777_720w.mp4',
                width: 720,
                height: 1280,
                duration: 60000,
              },
            },
          },
          image: {
            images: {
              originals: {
                url: 'https://i.pinimg.com/originals/77/77/77/77777777777777777777777777777777.jpg',
              },
            },
          },
        },
      ],
    },
  };

  const parsed = parsePinterestPin(
    '<html><head></head><body></body></html>',
    'https://www.pinterest.com/pin/777/',
    pin
  );
  assert.ok(parsed);
  assert.equal(parsed.type, 'video');
  assert.equal(parsed.title, 'A calm nature video — enjoy the scenery');
  assert.equal(parsed.author.username, 'NaturesSecrets1');
  assert.equal(parsed.author.nickname, "Nature's Secrets");
  assert.equal(parsed.duration, 60);
  assert.match(parsed.videoUrl, /\.mp4$/);
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.stats.likes, 42);
});

test('parsePinterestPin falls back to JSON-LD and Open Graph', () => {
  const html =
    '<html><head>' +
    '<meta property="og:title" content="OG title">' +
    '<meta property="og:image" content="https://i.pinimg.com/736x/11/22/33/11112222333344445555666677778888.jpg">' +
    '</head><body>' +
    '<script type="application/ld+json">' +
    JSON.stringify({
      '@type': 'SocialMediaPosting',
      headline: 'JSON-LD title',
      datePublished: '2023-01-01T00:00:00.000Z',
      author: { '@type': 'Person', name: 'LD Author', alternateName: 'ldauthor' },
      image:
        'https://i.pinimg.com/originals/11/22/33/11112222333344445555666677778888.jpg',
    }) +
    '</script></body></html>';

  const parsed = parsePinterestPin(html, 'https://www.pinterest.com/pin/333/');
  assert.ok(parsed);
  assert.equal(parsed.pinId, '333');
  assert.equal(parsed.title, 'JSON-LD title');
  assert.equal(parsed.author.username, 'ldauthor');
  assert.equal(parsed.author.nickname, 'LD Author');
  assert.equal(parsed.createdAt, Date.parse('2023-01-01T00:00:00.000Z') / 1000);
  assert.equal(parsed.images.length, 1);
});

test('pinterestHasMedia rejects empty shells from deleted pins', () => {
  assert.equal(pinterestHasMedia(null), false);
  assert.equal(pinterestHasMedia({}), false);
  assert.equal(
    pinterestHasMedia({ title: 'Pinterest pin', images: [], videoUrl: null, cover: null }),
    false
  );
  assert.equal(
    pinterestHasMedia({ images: [], videoUrl: null, cover: 'https://i.pinimg.com/x.jpg' }),
    true
  );
  assert.equal(
    pinterestHasMedia({ images: ['https://i.pinimg.com/x.jpg'], videoUrl: null, cover: null }),
    true
  );
  assert.equal(
    pinterestHasMedia({ images: [], videoUrl: 'https://v1.pinimg.com/x.mp4', cover: null }),
    true
  );
});

test('buildZip creates a readable single-entry ZIP', () => {
  const zip = buildZip([
    { name: 'image-1.jpg', data: Buffer.from('hello zip') },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.ok(zip.includes(Buffer.from('image-1.jpg')));
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), 1);
});

/* ------------------------------------------------------------------ */
/* Facebook                                                            */
/* ------------------------------------------------------------------ */

test('extractFacebookUrl accepts public Facebook hosts only', () => {
  const watch = extractFacebookUrl(
    'https://www.facebook.com/watch/?v=1686472756520976#comments'
  );
  assert.ok(watch);
  assert.equal(watch.protocol, 'https:');
  assert.equal(watch.hash, '');
  assert.equal(watch.searchParams.get('v'), '1686472756520976');

  const short = extractFacebookUrl('http://fb.watch/abc123/');
  assert.ok(short);
  assert.equal(short.protocol, 'https:');
  assert.equal(short.hostname, 'fb.watch');

  assert.ok(extractFacebookUrl('https://m.facebook.com/reel/1461575164618986/'));
  assert.ok(extractFacebookUrl('https://facebook.com/facebook/videos/10153231379946729/'));

  assert.equal(extractFacebookUrl('https://www.tiktok.com/@user/video/1'), null);
  assert.equal(extractFacebookUrl('https://evilfacebook.com/watch/?v=1'), null);
  assert.equal(extractFacebookUrl('https://facebook.com.evil.example/watch/?v=1'), null);
  assert.equal(extractFacebookUrl('ftp://www.facebook.com/watch/?v=1'), null);
  assert.equal(extractFacebookUrl('not a link'), null);
  assert.equal(extractFacebookUrl(''), null);
});

test('isFacebookHost and isFacebookCdnHost use suffix-safe matching', () => {
  assert.equal(isFacebookHost('www.facebook.com'), true);
  assert.equal(isFacebookHost('fb.watch'), true);
  assert.equal(isFacebookHost('facebook.com.evil.example'), false);
  assert.equal(isFacebookHost('notfacebook.com'), false);

  assert.equal(isFacebookCdnHost('video.ffjr1-4.fna.fbcdn.net'), true);
  assert.equal(isFacebookCdnHost('scontent.xx.fbsbx.com'), true);
  assert.equal(isFacebookCdnHost('www.facebook.com'), false);
});

test('extractFacebookId understands watch, reel, videos and photo links', () => {
  assert.equal(
    extractFacebookId('https://www.facebook.com/watch/?v=1686472756520976'),
    '1686472756520976'
  );
  assert.equal(
    extractFacebookId('https://www.facebook.com/reel/1461575164618986/'),
    '1461575164618986'
  );
  assert.equal(
    extractFacebookId(
      'https://www.facebook.com/facebook/videos/10153231379946729/'
    ),
    '10153231379946729'
  );
  assert.equal(
    extractFacebookId('https://www.facebook.com/photo/?fbid=1675983760563660'),
    '1675983760563660'
  );
  assert.equal(
    extractFacebookId('https://www.facebook.com/NASA/posts/122157291110703114/'),
    '122157291110703114'
  );
  assert.equal(extractFacebookId('https://www.facebook.com/NASA/'), null);
});

test('parseFacebookVideoSources prefers HD and tolerates null HD', () => {
  const hd =
    'https://video.ffjr1-4.fna.fbcdn.net/o1/v/t2/f2/m412/hd-clip.mp4';
  const sd =
    'https://video.ffjr8-1.fna.fbcdn.net/o1/v/t2/f2/m412/sd-clip.mp4';
  const escaped = (value) => value.replace(/\//g, '\\/');

  const withBoth = parseFacebookVideoSources(
    `<script>{"hd_src":"${escaped(hd)}","sd_src":"${escaped(sd)}"}</script>`
  );
  assert.equal(withBoth.hd, hd);
  assert.equal(withBoth.sd, sd);
  assert.deepEqual(withBoth.candidates, [hd, sd]);

  const sdOnly = parseFacebookVideoSources(
    `<script>{"hd_src":null,"sd_src":"${escaped(sd)}"}</script>`
  );
  assert.equal(sdOnly.hd, null);
  assert.equal(sdOnly.sd, sd);
  assert.deepEqual(sdOnly.candidates, [sd]);

  const native = parseFacebookVideoSources(
    `<script>{"browser_native_hd_url":"${escaped(hd)}",` +
      `"browser_native_sd_url":"${escaped(sd)}"}</script>`
  );
  assert.equal(native.hd, hd);
  assert.deepEqual(native.candidates, [hd, sd]);

  const untrusted = parseFacebookVideoSources(
    `<script>{"hd_src":"https:\\/\\/evil.example\\/hd.mp4",` +
      `"sd_src":"${escaped(sd)}"}</script>`
  );
  assert.equal(untrusted.hd, null);
  assert.deepEqual(untrusted.candidates, [sd]);

  const og = parseFacebookVideoSources(
    `<meta property="og:video" content="https://video.xx.fbcdn.net/v/clip.mp4">`
  );
  assert.equal(og.ogVideo, 'https://video.xx.fbcdn.net/v/clip.mp4');
  assert.equal(og.candidates[0], og.ogVideo);
});

test('parseFacebookMetadata cleans titles, stats and duration', () => {
  const html =
    '<html><head>' +
    '<title>12K views · 1.2K reactions | Great clip | NASA</title>' +
    '<meta property="og:title" content="12K views · 1.2K reactions | Great clip | NASA">' +
    '<meta property="og:description" content="A test clip from space.">' +
    '<meta property="og:image" content="https://scontent.xx.fbcdn.net/v/cover.jpg">' +
    '<meta property="og:type" content="video.other">' +
    '<meta property="og:url" content="https://www.facebook.com/NASA/videos/123456789/">' +
    '<meta property="og:video" content="https://video.xx.fbcdn.net/v/clip.mp4">' +
    '</head><body>' +
    '{"playable_duration_in_ms":74000,"creation_time":1700000000}' +
    '</body></html>';

  const meta = parseFacebookMetadata(
    html,
    'https://www.facebook.com/NASA/videos/123456789/'
  );
  assert.equal(meta.title, 'Great clip');
  assert.equal(meta.description, 'A test clip from space.');
  assert.equal(meta.image, 'https://scontent.xx.fbcdn.net/v/cover.jpg');
  assert.equal(meta.authorUsername, 'NASA');
  assert.equal(meta.authorNickname, 'NASA');
  assert.equal(meta.isVideo, true);
  assert.equal(meta.duration, 74);
  assert.equal(meta.createdAt, 1700000000);
  assert.deepEqual(meta.stats, {
    plays: 12000,
    likes: 1200,
    comments: 0,
    shares: 0,
  });
});

test('mapFacebookMedia builds proxied video and photo payloads', () => {
  const hd =
    'https://video.ffjr1-4.fna.fbcdn.net/o1/v/t2/f2/m412/hd-clip.mp4';
  const cover = 'https://scontent.xx.fbcdn.net/v/cover.jpg';

  const video = mapFacebookMedia({
    id: '123456789',
    title: 'A clip',
    author: { username: 'NASA', nickname: 'NASA' },
    stats: { plays: 12000, likes: 1200 },
    videoUrl: hd,
    cover,
    images: [],
  });

  assert.equal(video.ok, true);
  assert.equal(video.source, 'facebook');
  assert.equal(video.type, 'video');
  assert.ok(video.video.url.startsWith('/api/media?u='));
  assert.ok(video.video.url.includes(encodeURIComponent(hd)));
  assert.match(video.video.download, /dl=1/);
  assert.match(video.video.download, /fn=NASA-123456789\.mp4/);
  assert.ok(video.cover.startsWith('/api/media?u='));
  assert.equal(video.images.length, 0);
  assert.equal(video.stats.plays, 12000);

  const photoUrl = 'https://scontent.xx.fbcdn.net/v/photo.jpg';
  const photo = mapFacebookMedia({
    id: '99',
    title: 'A photo',
    author: { username: 'NASA', nickname: 'NASA' },
    images: [photoUrl],
  });
  assert.equal(photo.type, 'photos');
  assert.equal(photo.video, null);
  assert.equal(photo.images.length, 1);
  assert.match(photo.images[0].download, /fn=NASA-99-1\.jpg/);
});

/* ------------------------------------------------------------------ */
/* Threads                                                             */
/* ------------------------------------------------------------------ */

test('extractThreadsUrl accepts post, short and share links only', () => {
  const post = extractThreadsUrl(
    'https://www.threads.net/@nasa/post/Dfc_lfaAgnE?utm_source=copy#fragment'
  );
  assert.ok(post);
  assert.equal(post.protocol, 'https:');
  assert.equal(post.hash, '');
  assert.equal(extractThreadsCode(post.href), 'Dfc_lfaAgnE');

  const short = extractThreadsUrl('https://threads.com/t/Dfc_lfaAgnE');
  assert.ok(short);
  assert.equal(extractThreadsCode(short.href), 'Dfc_lfaAgnE');

  const share = extractThreadsUrl('https://www.threads.com/share/AbCdEf12345');
  assert.ok(share);
  assert.equal(extractThreadsCode(share.href), 'AbCdEf12345');

  assert.equal(extractThreadsUrl('https://www.threads.com/@nasa'), null);
  assert.equal(extractThreadsUrl('https://example.com/@nasa/post/Dfc_lfaAgnE'), null);
  assert.equal(
    extractThreadsUrl('https://threads.com.evil.example/@nasa/post/Dfc_lfaAgnE'),
    null
  );
  assert.equal(extractThreadsUrl('ftp://threads.com/@nasa/post/Dfc_lfaAgnE'), null);
  assert.equal(extractThreadsUrl('not a link'), null);
});

test('isThreadsHost and isThreadsCdnHost use suffix-safe matching', () => {
  assert.equal(isThreadsHost('www.threads.com'), true);
  assert.equal(isThreadsHost('threads.net'), true);
  assert.equal(isThreadsHost('threads.com.evil.example'), false);
  assert.equal(isThreadsHost('notthreads.com'), false);

  assert.equal(isThreadsCdnHost('scontent.cdninstagram.com'), true);
  assert.equal(isThreadsCdnHost('instagram.ffjr1-5.fna.fbcdn.net'), true);
  assert.equal(isThreadsCdnHost('cdninstagram.com.evil.example'), false);
  assert.equal(isThreadsCdnHost('www.threads.com'), false);
});

test('parseThreadsPage finds the requested post among embedded posts', () => {
  const script = (value) =>
    '<script type="application/json" data-sjs>' +
    JSON.stringify(value) +
    '</script>';

  const html =
    script({
      data: {
        post: {
          code: 'WRONG1',
          pk: '1',
          video_versions: [
            {
              url: 'https://instagram.ffjr1-5.fna.fbcdn.net/wrong.mp4',
              width: 1920,
              height: 1080,
            },
          ],
        },
      },
    }) +
    script({
      data: {
        post: {
          code: 'RIGHT1',
          pk: '2',
          user: { username: 'nasa', full_name: 'NASA', is_verified: true },
          caption: { text: 'Hello from space' },
          taken_at: 1700000000,
          like_count: 120,
          video_versions: [
            {
              url: 'https://instagram.ffjr1-5.fna.fbcdn.net/right.mp4',
              width: 1280,
              height: 720,
            },
          ],
          image_versions2: {
            candidates: [
              {
                url: 'https://instagram.ffjr1-5.fna.fbcdn.net/cover.jpg',
                width: 640,
                height: 360,
              },
            ],
          },
          text_post_app_info: {
            direct_reply_count: 7,
            repost_count: 3,
            quote_count: 2,
            reshare_count: 1,
          },
        },
      },
    });

  const post = parseThreadsPage(html, 'RIGHT1');
  assert.ok(post);
  assert.equal(post.pk, '2');
  assert.equal(post.user.username, 'nasa');
  assert.equal(post.video_versions.length, 1);
  assert.equal(parseThreadsPage(html, 'MISSING'), null);
});

test('mapThreadsMedia builds video, photo and carousel payloads', () => {
  const videoUrl =
    'https://instagram.ffjr1-5.fna.fbcdn.net/o1/v/t16/f2/m84/clip.mp4';
  const coverUrl =
    'https://instagram.ffjr1-5.fna.fbcdn.net/v/t51/cover.jpg';
  const photoUrl =
    'https://instagram.ffjr1-5.fna.fbcdn.net/v/t51/photo.jpg';

  const video = mapThreadsMedia(
    {
      pk: '4025371820235557316',
      code: 'Dfc_lfaAgnE',
      user: {
        username: 'nasa',
        full_name: 'NASA',
        is_verified: true,
        profile_pic_url: 'https://scontent.cdninstagram.com/avatar.jpg',
      },
      caption: { text: 'A clip from space' },
      taken_at: 1700000000,
      like_count: 2422,
      video_versions: [{ url: videoUrl, width: 1280, height: 720 }],
      image_versions2: { candidates: [{ url: coverUrl, width: 640, height: 360 }] },
      text_post_app_info: {
        direct_reply_count: 177,
        repost_count: 210,
        quote_count: 47,
        reshare_count: 193,
      },
      permalink: 'https://www.threads.com/@nasa/post/Dfc_lfaAgnE',
    },
    'Dfc_lfaAgnE',
    'https://www.threads.com/@nasa/post/Dfc_lfaAgnE'
  );

  assert.equal(video.ok, true);
  assert.equal(video.source, 'threads');
  assert.equal(video.type, 'video');
  assert.equal(video.author.username, 'nasa');
  assert.equal(video.author.verified, true);
  assert.ok(video.video.url.startsWith('/api/media?u='));
  assert.ok(video.video.url.includes(encodeURIComponent(videoUrl)));
  assert.match(video.video.download, /dl=1/);
  assert.match(video.video.download, /fn=nasa-4025371820235557316\.mp4/);
  assert.ok(video.cover.startsWith('/api/media?u='));
  assert.equal(video.images.length, 0);
  assert.equal(video.stats.likes, 2422);
  assert.equal(video.stats.comments, 177);
  assert.equal(video.stats.shares, 403);
  assert.equal(video.stats.quotes, 47);

  const photo = mapThreadsMedia(
    {
      pk: '99',
      user: { username: 'nasa', full_name: 'NASA' },
      caption: { text: 'A photo' },
      image_versions2: {
        candidates: [
          { url: photoUrl, width: 1080, height: 720 },
          { url: photoUrl + '?small', width: 480, height: 320 },
        ],
      },
    },
    'PHOTO1',
    'https://www.threads.com/@nasa/post/PHOTO1'
  );
  assert.equal(photo.type, 'photos');
  assert.equal(photo.video, null);
  assert.equal(photo.images.length, 1);
  assert.equal(photo.images[0].kind, 'image');
  assert.match(photo.images[0].download, /fn=nasa-99\.jpg/);

  const carousel = mapThreadsMedia(
    {
      pk: '3917137781558524127',
      user: { username: 'nasa' },
      carousel_media: [
        {
          media_type: 1,
          image_versions2: { candidates: [{ url: photoUrl, width: 4096, height: 2731 }] },
        },
        {
          media_type: 2,
          video_versions: [{ url: videoUrl, width: 1280, height: 720 }],
          image_versions2: { candidates: [{ url: coverUrl, width: 640, height: 360 }] },
        },
      ],
    },
    'CAROUSEL1',
    'https://www.threads.com/@nasa/post/CAROUSEL1'
  );
  assert.equal(carousel.type, 'photos');
  assert.equal(carousel.video, null);
  assert.equal(carousel.images.length, 2);
  assert.equal(carousel.images[0].kind, 'image');
  assert.equal(carousel.images[1].kind, 'video');
  assert.ok(carousel.images[1].poster.startsWith('/api/media?u='));
  assert.match(carousel.images[1].download, /fn=nasa-3917137781558524127-2\.mp4/);

  // A one-slide carousel behaves like a single-media post.
  const single = mapThreadsMedia(
    {
      pk: '7',
      user: { username: 'nasa' },
      carousel_media: [
        {
          media_type: 2,
          video_versions: [{ url: videoUrl, width: 1280, height: 720 }],
        },
      ],
    },
    'SINGLE1',
    'https://www.threads.com/@nasa/post/SINGLE1'
  );
  assert.equal(single.type, 'video');
  assert.ok(single.video);
  assert.equal(single.images.length, 0);
});

/* ------------------------------------------------------------------ */
/* Instagram                                                           */
/* ------------------------------------------------------------------ */

test('extractInstagramUrl accepts post, reel, tv and share links only', () => {
  for (const [link, code] of [
    ['https://www.instagram.com/p/DW1nTDiDvnF/?igsh=abc', 'DW1nTDiDvnF'],
    ['https://instagram.com/reel/DVyYwEAAu4O/', 'DVyYwEAAu4O'],
    ['https://www.instagram.com/tv/ABC12345/', 'ABC12345'],
    ['https://www.instagram.com/nasa/p/DW1nTDiDvnF/', 'DW1nTDiDvnF'],
  ]) {
    const url = extractInstagramUrl(link);
    assert.ok(url, link);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hash, '');
    assert.equal(extractInstagramCode(url.href), code);
  }

  const share = extractInstagramUrl('https://www.instagram.com/share/AbCdEf12345/');
  assert.ok(share);
  assert.equal(extractInstagramCode(share.href), null);

  assert.equal(extractInstagramUrl('https://www.instagram.com/nasa/'), null);
  assert.equal(extractInstagramUrl('https://example.com/p/DW1nTDiDvnF/'), null);
  assert.equal(
    extractInstagramUrl('https://instagram.com.evil.example/p/DW1nTDiDvnF/'),
    null
  );
  assert.equal(extractInstagramUrl('ftp://www.instagram.com/p/DW1nTDiDvnF/'), null);
  assert.equal(extractInstagramUrl('not a link'), null);
});

test('isInstagramHost uses suffix-safe matching', () => {
  assert.equal(isInstagramHost('www.instagram.com'), true);
  assert.equal(isInstagramHost('instagram.com'), true);
  assert.equal(isInstagramHost('instagr.am'), true);
  assert.equal(isInstagramHost('instagram.com.evil.example'), false);
  assert.equal(isInstagramHost('notinstagram.com'), false);
});

test('parseInstagramEmbed decodes the double-encoded contextJSON', () => {
  const payload = {
    gql_data: {
      shortcode_media: {
        __typename: 'GraphVideo',
        id: '3851',
        shortcode: 'DVyYwEAAu4O',
        is_video: true,
        video_url:
          'https://instagram.fdxb3-2.fna.fbcdn.net/o1/v/t2/f2/m86/clip.mp4',
        display_resources: [
          {
            src: 'https://instagram.fdxb3-3.fna.fbcdn.net/v/t51/cover.jpg',
            config_width: 640,
            config_height: 1136,
          },
        ],
      },
    },
  };
  const encoded = JSON.stringify(JSON.stringify(payload));
  const html =
    '<script>window.x = {"contextJSON":' + encoded + '};</script>';

  const media = parseInstagramEmbed(html, 'DVyYwEAAu4O');
  assert.ok(media);
  assert.equal(media.id, '3851');
  assert.equal(media.is_video, true);
  assert.equal(parseInstagramEmbed(html, 'OTHER123'), null);

  const missing = '<script>window.x = {"contextJSON":null};</script>';
  assert.equal(parseInstagramEmbed(missing, 'DVyYwEAAu4O'), null);
});

test('mapInstagramMedia builds video, photo and carousel payloads', () => {
  const videoUrl =
    'https://instagram.fdxb3-2.fna.fbcdn.net/o1/v/t2/f2/m86/clip.mp4';
  const coverUrl =
    'https://instagram.fdxb3-3.fna.fbcdn.net/v/t51/cover.jpg';
  const photoUrl =
    'https://instagram.ffjr1-6.fna.fbcdn.net/v/t51/photo.jpg';
  const owner = {
    username: 'nasa',
    is_verified: true,
    profile_pic_url: 'https://scontent.cdninstagram.com/avatar.jpg',
  };

  const video = mapInstagramMedia(
    {
      __typename: 'GraphVideo',
      id: '3851249487301504526',
      shortcode: 'DVyYwEAAu4O',
      is_video: true,
      video_url: videoUrl,
      video_duration: 32.213,
      video_view_count: 2743903,
      display_url: coverUrl,
      display_resources: [
        { src: coverUrl, config_width: 640, config_height: 1136 },
      ],
      edge_media_to_caption: { edges: [{ node: { text: 'A public reel' } }] },
      edge_liked_by: { count: 335891 },
      edge_media_to_comment: { count: 2208 },
      owner,
    },
    'DVyYwEAAu4O',
    'reel',
    'https://www.instagram.com/reel/DVyYwEAAu4O/'
  );

  assert.equal(video.ok, true);
  assert.equal(video.source, 'instagram');
  assert.equal(video.type, 'video');
  assert.equal(video.author.username, 'nasa');
  assert.equal(video.author.verified, true);
  assert.ok(video.video.url.startsWith('/api/media?u='));
  assert.ok(video.video.url.includes(encodeURIComponent(videoUrl)));
  assert.match(video.video.download, /dl=1/);
  assert.match(
    video.video.download,
    /fn=nasa-3851249487301504526\.mp4/
  );
  assert.ok(video.cover.startsWith('/api/media?u='));
  assert.equal(video.images.length, 0);
  assert.equal(video.stats.plays, 2743903);
  assert.equal(video.stats.likes, 335891);
  assert.equal(video.stats.comments, 2208);
  assert.equal(video.duration, 32);
  assert.equal(video.title, 'A public reel');
  assert.equal(video.permalink, 'https://www.instagram.com/reel/DVyYwEAAu4O/');

  const photo = mapInstagramMedia(
    {
      __typename: 'GraphImage',
      id: '99',
      shortcode: 'PHOTO1',
      is_video: false,
      display_url: photoUrl + '?small',
      display_resources: [
        { src: photoUrl, config_width: 1080, config_height: 1350 },
        { src: photoUrl + '?small', config_width: 480, config_height: 600 },
      ],
      owner,
    },
    'PHOTO1',
    'p',
    'https://www.instagram.com/p/PHOTO1/'
  );
  assert.equal(photo.type, 'photos');
  assert.equal(photo.video, null);
  assert.equal(photo.images.length, 1);
  assert.equal(photo.images[0].kind, 'image');
  assert.match(photo.images[0].download, /fn=nasa-99\.jpg/);

  const carousel = mapInstagramMedia(
    {
      __typename: 'GraphSidecar',
      id: '3870172288071432645',
      shortcode: 'CAROUSEL1',
      is_video: false,
      edge_sidecar_to_children: {
        edges: [
          {
            node: {
              is_video: false,
              display_url: photoUrl,
              display_resources: [
                { src: photoUrl, config_width: 1080, config_height: 1350 },
              ],
            },
          },
          {
            node: {
              is_video: true,
              video_url: videoUrl,
              display_url: coverUrl,
              display_resources: [
                { src: coverUrl, config_width: 640, config_height: 1136 },
              ],
            },
          },
        ],
      },
      owner,
    },
    'CAROUSEL1',
    'p',
    'https://www.instagram.com/p/CAROUSEL1/'
  );
  assert.equal(carousel.type, 'photos');
  assert.equal(carousel.video, null);
  assert.equal(carousel.images.length, 2);
  assert.equal(carousel.images[0].kind, 'image');
  assert.equal(carousel.images[1].kind, 'video');
  assert.ok(carousel.images[1].poster.startsWith('/api/media?u='));
  assert.match(
    carousel.images[1].download,
    /fn=nasa-3870172288071432645-2\.mp4/
  );
});

test('isInstagramBlockedPage detects logins, rate limits and checkpoints', () => {
  assert.equal(isInstagramBlockedPage(200, '<html>normal embed</html>'), false);
  assert.equal(isInstagramBlockedPage(429, ''), true);
  assert.equal(isInstagramBlockedPage(401, ''), true);
  assert.equal(isInstagramBlockedPage(403, ''), true);
  assert.equal(
    isInstagramBlockedPage(200, '<a href="/accounts/login/?next=/p/x/">Log in</a>'),
    true
  );
  assert.equal(
    isInstagramBlockedPage(200, 'Please wait a few minutes before you try again.'),
    true
  );
  assert.equal(
    isInstagramBlockedPage(200, '{"message":"checkpoint_required"}'),
    true
  );
  assert.equal(
    isInstagramBlockedPage(
      200,
      '{"contextJSON":"{\\"shortcode_media\\":{}}"} <a href="/accounts/login/">Log in</a>'
    ),
    false
  );
});

/* ------------------------------------------------------------------ */
/* Deployment helpers (Koyeb / proxy)                                  */
/* ------------------------------------------------------------------ */

test('shouldTrustProxy auto-detects Koyeb and respects overrides', () => {
  assert.equal(shouldTrustProxy({}), false);
  assert.equal(shouldTrustProxy({ TRUST_PROXY: '1' }), true);
  assert.equal(shouldTrustProxy({ TRUST_PROXY: 'true' }), true);
  assert.equal(shouldTrustProxy({ TRUST_PROXY: '0' }), false);
  assert.equal(shouldTrustProxy({ KOYEB_APP_NAME: 'fastmediadl' }), true);
  assert.equal(shouldTrustProxy({ KOYEB_SERVICE_NAME: 'fastmediadl' }), true);
  assert.equal(shouldTrustProxy({ KOYEB_REGION: 'fra' }), true);
  assert.equal(
    shouldTrustProxy({ KOYEB_PUBLIC_DOMAIN: 'fastmediadl.koyeb.app' }),
    true
  );
  assert.equal(
    shouldTrustProxy({ TRUST_PROXY: '0', KOYEB_APP_NAME: 'fastmediadl' }),
    false
  );
  assert.equal(isKoyebHosted({}), false);
  assert.equal(isKoyebHosted({ KOYEB_PUBLIC_DOMAIN: 'x.koyeb.app' }), true);
});

test('resolvePublicOrigin prefers PUBLIC_ORIGIN over Koyeb', () => {
  assert.equal(resolvePublicOrigin({}), '');
  assert.equal(
    resolvePublicOrigin({ PUBLIC_ORIGIN: 'https://fastmediadl.example.com/' }),
    'https://fastmediadl.example.com'
  );
  assert.equal(
    resolvePublicOrigin({ KOYEB_PUBLIC_DOMAIN: 'fastmediadl.koyeb.app' }),
    'https://fastmediadl.koyeb.app'
  );
  assert.equal(
    resolvePublicOrigin({
      PUBLIC_ORIGIN: 'https://custom.example.com',
      KOYEB_PUBLIC_DOMAIN: 'fastmediadl.koyeb.app',
    }),
    'https://custom.example.com'
  );
  assert.equal(
    resolvePublicOrigin({ KOYEB_PUBLIC_DOMAIN: 'https://fastmediadl.koyeb.app/' }),
    'https://fastmediadl.koyeb.app'
  );
});


/* ------------------------------------------------------------------ */
/* yt-dlp fallback mapping                                             */
/* ------------------------------------------------------------------ */

test('yt-dlp mapping picks the best direct MP4 and audio track', () => {
  const info = {
    id: '7106594312292453675',
    title: 'Test clip',
    description: 'A description',
    duration: 24,
    timestamp: 1700000000,
    uploader: 'Creator Name',
    uploader_id: '@creator',
    webpage_url: 'https://www.tiktok.com/@creator/video/7106594312292453675',
    thumbnail: 'https://p16-common-sign.tiktokcdn.com/thumb.jpg',
    view_count: 1200,
    like_count: 34,
    comment_count: 5,
    formats: [
      {
        format_id: 'audio',
        url: 'https://v77.tiktokcdn.com/audio.m4a',
        ext: 'm4a',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        abr: 128,
      },
      {
        format_id: 'hls-720',
        url: 'https://v19.tiktokcdn.com/video.m3u8',
        ext: 'mp4',
        vcodec: 'avc1',
        acodec: 'mp4a.40.2',
        height: 720,
        protocol: 'm3u8_native',
      },
      {
        format_id: 'download',
        url: 'https://v19.tiktokcdn.com/watermarked.mp4',
        ext: 'mp4',
        vcodec: 'avc1',
        acodec: 'mp4a.40.2',
        height: 720,
        tbr: 1200,
        format_note: 'watermarked',
      },
      {
        format_id: 'play',
        url: 'https://v19-webapp-prime.tiktok.com/play.mp4',
        ext: 'mp4',
        vcodec: 'avc1',
        acodec: 'mp4a.40.2',
        height: 1080,
        tbr: 2400,
      },
    ],
  };

  assert.equal(pickYtDlpVideo(info), info.formats[3].url);
  assert.equal(pickYtDlpAudio(info), info.formats[0].url);

  const mapped = mapYtDlpInfo(info, 'tiktok', info.webpage_url);
  assert.ok(mapped);
  assert.equal(mapped.ok, true);
  assert.equal(mapped.source, 'tiktok');
  assert.equal(mapped.engine, 'ytdlp');
  assert.equal(mapped.type, 'video');
  assert.equal(mapped.id, info.id);
  assert.equal(mapped.title, 'Test clip');
  assert.equal(mapped.description, 'A description');
  assert.equal(mapped.duration, 24);
  assert.equal(mapped.createdAt, 1700000000);
  assert.equal(mapped.author.username, 'Creator Name');
  assert.equal(mapped.author.nickname, 'Creator Name');
  assert.equal(mapped.stats.plays, 1200);
  assert.equal(mapped.stats.likes, 34);
  assert.deepEqual(mapped.images, []);

  const video = new URL(mapped.video.url, 'https://fastmediadl.test');
  assert.equal(video.pathname, '/api/ytdlp/media');
  assert.ok(video.searchParams.get('t'));
  const download = new URL(mapped.video.download, 'https://fastmediadl.test');
  assert.equal(download.pathname, '/api/ytdlp/media');
  assert.equal(download.searchParams.get('t'), video.searchParams.get('t'));
  assert.equal(download.searchParams.get('dl'), '1');
  assert.match(download.searchParams.get('fn'), /\.mp4$/);
  assert.ok(mapped.audio.url.startsWith('/api/ytdlp/media?t='));

  const audio = new URL(mapped.audio.url, 'https://fastmediadl.test');
  assert.ok(audio.searchParams.get('t'));
  assert.notEqual(audio.searchParams.get('t'), video.searchParams.get('t'));
  assert.ok(mapped.cover.startsWith('/api/media?u='));
  assert.equal(
    new URL(mapped.cover, 'https://fastmediadl.test').searchParams.get('u'),
    info.thumbnail
  );
});

test('yt-dlp ranking prefers H.264 and portrait resolution', () => {
  const info = {
    formats: [
      {
        format_id: 'h265-1080',
        url: 'https://v19.tiktokcdn.com/hevc.mp4',
        ext: 'mp4',
        vcodec: 'bytevc1',
        acodec: 'mp4a',
        width: 1920,
        height: 1080,
      },
      {
        format_id: 'h264-540',
        url: 'https://v19.tiktokcdn.com/avc.mp4',
        ext: 'mp4',
        vcodec: 'h264',
        acodec: 'mp4a',
        width: 1024,
        height: 576,
      },
      {
        format_id: 'portrait-720',
        url: 'https://v19.tiktokcdn.com/portrait.webm',
        ext: 'webm',
        vcodec: 'vp9',
        acodec: 'opus',
        width: 1080,
        height: 1920,
      },
    ],
  };
  assert.equal(pickYtDlpVideo(info), 'https://v19.tiktokcdn.com/avc.mp4');
});

test('yt-dlp mapping rejects HLS-only and unlisted CDN results', () => {
  const hlsOnly = {
    id: 'x',
    formats: [
      {
        format_id: 'hls',
        url: 'https://vod3.cf.dmcdn.net/sec2(abc)/video/1.m3u8',
        ext: 'mp4',
        vcodec: 'avc1',
        acodec: 'mp4a',
        protocol: 'm3u8_native',
      },
    ],
  };
  assert.equal(pickYtDlpVideo(hlsOnly), null);
  assert.equal(mapYtDlpInfo(hlsOnly, 'dailymotion', 'https://dm.test/x'), null);

  assert.equal(
    isAllowedYtDlpMediaUrl('https://evil.example.com/video.mp4'),
    false
  );
  assert.equal(
    isAllowedYtDlpMediaUrl('https://v19.tiktokcdn.com/video.mp4'),
    true
  );
  assert.equal(
    isAllowedYtDlpMediaUrl('https://v19.tiktokcdn.com/video.mp4.m3u8'),
    false
  );
  assert.equal(
    isDirectYtDlpFormat({
      url: 'https://v19.tiktokcdn.com/video.m3u8',
      ext: 'mp4',
    }),
    false
  );
  assert.equal(
    isDirectYtDlpFormat({
      url: 'https://evil.example.com/video.mp4',
      ext: 'mp4',
    }),
    false
  );
});

test('VK URL helpers accept video and video_ext links only', () => {
  const url = extractVkUrl(
    'https://m.vk.com/video-220754053_456246043?list=abc#t=10'
  );
  assert.ok(url);
  assert.equal(url.href, 'https://vk.com/video-220754053_456246043');

  const ext = extractVkUrl(
    'https://vk.com/video_ext.php?oid=-188237830&id=456239803&hash=abc'
  );
  assert.ok(ext);
  assert.equal(ext.href, 'https://vk.com/video-188237830_456239803');

  assert.equal(
    extractVkUrl('https://vkvideo.ru/video-123_456').href,
    'https://vk.com/video-123_456'
  );
  assert.ok(extractVkUrl('-123_456'));
  assert.equal(normalizeVkVideoId('hello video -9_42 there'), '-9_42');
  assert.equal(extractVkUrl('https://vk.com/feed'), null);
  assert.equal(extractVkUrl('https://example.com/video-1_2'), null);
});

test('parseVkMetadata reads the comment-wrapped player payload', () => {
  const params = {
    md_title: 'Test VK video &#33;',
    description: 'Line one<br>Line two',
    duration: '1:02',
    date: 1700000000,
    md_author: 'FastMediaDL',
    author_href: 'https://vk.com/team',
    author_photo: 'https://sun9-1.userapi.com/avatar.jpg',
    first_frame_1280: 'https://iv.okcdn.ru/cover.jpg',
    url1080: 'https://vkvd1.okcdn.ru/high.mp4?sig=1',
    url720: 'https://vkvd1.okcdn.ru/mid.mp4?sig=2',
    url480: 'https://vkvd1.okcdn.ru/low.mp4?sig=3',
    url240: '',
  };
  const holder = {
    player: { type: 'vk', params: [params] },
    mvData: { likes: 56, commcount: 7, authorNameGenitive: 'FastMediaDL' },
    videoModalInfoData: { views: 1234, ownerVerified: true },
  };
  const raw =
    '<!--' +
    JSON.stringify({ payload: [0, ['ignored', holder]] }) +
    '-->';

  const parsed = parseVkMetadata(raw);
  assert.ok(parsed);
  assert.equal(parsed.params.md_title, params.md_title);
  assert.equal(parseVkMetadata('nope'), null);

  const mapped = mapVkVideo(parsed, 'https://vk.com/video-1_2', '-1_2');
  assert.equal(mapped.title, 'Test VK video !');
  assert.equal(mapped.description, 'Line one Line two');
  assert.equal(mapped.duration, 62);
  assert.equal(mapped.createdAt, 1700000000);
  assert.equal(mapped.author.username, 'team');
  assert.equal(mapped.author.nickname, 'FastMediaDL');
  assert.equal(mapped.author.verified, true);
  assert.equal(mapped.stats.plays, 1234);
  assert.equal(mapped.stats.likes, 56);
  assert.equal(mapped.stats.comments, 7);
  assert.equal(parseVideoSeconds('12:34'), 754);
  assert.equal(parseVideoSeconds('1:02:03'), 3723);
  assert.equal(parseVideoSeconds('PT1M2S'), 62);

  const video = new URL(mapped.video.url, 'https://fastmediadl.test');
  assert.equal(
    video.searchParams.get('u'),
    'https://vkvd1.okcdn.ru/high.mp4?sig=1'
  );
  assert.match(video.searchParams.get('alt'), /mid\.mp4/);
  assert.match(mapped.video.download, /dl=1/);
  assert.match(mapped.video.download, /fn=team--1_2\.mp4/);
  assert.match(mapped.cover, /^\/api\/media\?u=/);
  assert.match(mapped.author.avatar, /^\/api\/media\?u=/);
});

test('Vimeo URL helpers support player, channel and unlisted links', () => {
  assert.equal(
    extractVimeoUrl('https://player.vimeo.com/video/76979871?h=abc123').href,
    'https://vimeo.com/76979871?h=abc123'
  );
  assert.equal(
    extractVimeoUrl('https://vimeo.com/channels/staffpicks/1252153244').href,
    'https://vimeo.com/1252153244'
  );
  assert.equal(extractVimeoId('https://vimeo.com/123456789'), '123456789');
  assert.equal(extractVimeoHash('https://vimeo.com/123456789/abcDEF'), 'abcDEF');
  assert.equal(extractVimeoUrl('https://example.com/123456789'), null);
  assert.equal(extractVimeoUrl('https://vimeo.com/channels/staffpicks'), null);
});

test('vimeoRenditions and mapVimeoVideo choose the largest MP4', () => {
  const data = {
    uri: '/videos/123456789',
    name: 'A Vimeo test',
    description: '<b>Hello</b> world',
    link: 'https://vimeo.com/123456789',
    duration: 42,
    width: 1920,
    height: 1080,
    created_time: '2024-01-02T03:04:05+00:00',
    pictures: {
      sizes: [
        { width: 640, height: 360, link: 'https://i.vimeocdn.com/small.jpg' },
        { width: 1280, height: 720, link: 'https://i.vimeocdn.com/large.jpg' },
      ],
    },
    files: [
      {
        quality: 'sd',
        type: 'video/mp4',
        width: 640,
        height: 360,
        size: 100,
        link: 'https://player.vimeo.com/progressive_redirect/low.mp4',
      },
      {
        quality: 'hd',
        type: 'video/mp4',
        width: 1920,
        height: 1080,
        size: 300,
        link: 'https://player.vimeo.com/progressive_redirect/high.mp4',
      },
      {
        quality: 'hls',
        type: 'video/mp4',
        link: 'https://player.vimeo.com/play/hls.m3u8',
      },
    ],
    download: [
      {
        quality: 'hd',
        width: 1280,
        height: 720,
        size: 200,
        link: 'https://player.vimeo.com/progressive_redirect/download.mp4',
      },
    ],
    user: {
      name: 'Vimeo Staff',
      link: 'https://vimeo.com/staff',
      pictures: {
        sizes: [{ width: 100, height: 100, link: 'https://i.vimeocdn.com/avatar.jpg' }],
      },
    },
    stats: { plays: 900 },
    metadata: { connections: { likes: { total: 42 } } },
  };

  const renditions = vimeoRenditions(data);
  assert.equal(renditions.length, 3);
  assert.equal(renditions[0].width, 1920);

  const mapped = mapVimeoVideo(data, 'https://vimeo.com/123456789', '123456789');
  assert.equal(mapped.title, 'A Vimeo test');
  assert.equal(mapped.description, 'Hello world');
  assert.equal(mapped.duration, 42);
  assert.equal(mapped.author.username, 'staff');
  assert.equal(mapped.author.nickname, 'Vimeo Staff');
  assert.equal(mapped.stats.plays, 900);
  assert.equal(mapped.stats.likes, 42);

  const video = new URL(mapped.video.url, 'https://fastmediadl.test');
  assert.equal(
    video.searchParams.get('u'),
    'https://player.vimeo.com/progressive_redirect/high.mp4'
  );
  assert.match(video.searchParams.get('alt'), /low\.mp4/);
  assert.match(mapped.video.download, /dl=1/);
  assert.match(mapped.video.download, /staff-123456789\.mp4/);
  assert.equal(mapped.cover, mediaProxy('https://i.vimeocdn.com/large.jpg'));
});

test('Dailymotion URL helpers read video, embed and short links', () => {
  assert.equal(
    extractDailymotionUrl('https://www.dailymotion.com/video/xc4g0c2_orcas').href,
    'https://www.dailymotion.com/video/xc4g0c2_orcas'
  );
  assert.equal(
    extractDailymotionId('https://www.dailymotion.com/embed/video/xc4g0c2'),
    'xc4g0c2'
  );
  assert.equal(
    extractDailymotionId('https://dai.ly/xc4g0c2?playlist=x123'),
    'xc4g0c2'
  );
  assert.equal(extractDailymotionUrl('https://example.com/video/xc4g0c2'), null);
  assert.equal(extractDailymotionId('https://www.dailymotion.com/user/name'), null);
});

test('Dailymotion HLS parsers select renditions and absolute segments', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=360x640,NAME="380"',
    'low/manifest.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=480x848,NAME="480"',
    'high/manifest.m3u8#cell=cf3',
    '#EXT-X-STREAM-INF:BANDWIDTH=1600000,RESOLUTION=1920x1080,NAME="1080"',
    'https://cdn.example/1080/manifest.m3u8',
  ].join('\n');

  const variants = parseDailymotionMaster(master, 'https://cdn.example/master.m3u8');
  assert.equal(variants.length, 3);
  assert.equal(variants[0].url, 'https://cdn.example/low/manifest.m3u8');
  assert.equal(variants[1].width, 480);
  assert.equal(pickDailymotionVariant(variants).name, '1080');
  assert.equal(pickDailymotionVariant(variants, '480').height, 848);
  assert.equal(pickDailymotionVariant(variants, '1080').width, 1920);

  const variant = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:2.5,',
    '0.m4s',
    '#EXTINF:3.0,',
    '1.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsed = parseDailymotionVariant(
    variant,
    'https://cdn.example/high/manifest.m3u8'
  );
  assert.equal(parsed.init, 'https://cdn.example/high/init.mp4');
  assert.deepEqual(parsed.segments, [
    'https://cdn.example/high/0.m4s',
    'https://cdn.example/high/1.m4s',
  ]);
  assert.equal(parsed.duration, 5.5);
});

test('mapDailymotionVideo builds cover, author and assembled media links', () => {
  const data = {
    id: 'xc4g0c2',
    title: 'Orcas &#38; friends',
    description: '<p>Sea life</p>',
    duration: 57,
    created_time: 1796984023,
    verified: true,
    owner: {
      username: 'khaleejtimes',
      screenname: 'Khaleej Times',
      avatars: { 60: 'https://s2.dmcdn.net/u/small', 240: 'https://s2.dmcdn.net/u/large' },
    },
    thumbnails: {
      240: 'https://s2.dmcdn.net/v/small',
      1080: 'https://s2.dmcdn.net/v/large',
    },
  };
  const mapped = mapDailymotionVideo(data, 'xc4g0c2');
  assert.equal(mapped.title, 'Orcas & friends');
  assert.equal(mapped.description, 'Sea life');
  assert.equal(mapped.duration, 57);
  assert.equal(mapped.author.username, 'khaleejtimes');
  assert.equal(mapped.author.nickname, 'Khaleej Times');
  assert.equal(mapped.author.verified, true);
  assert.equal(mapped.author.avatar, mediaProxy('https://s2.dmcdn.net/u/large'));
  assert.equal(mapped.cover, mediaProxy('https://s2.dmcdn.net/v/large'));
  assert.equal(mapped.video.url, '/api/dailymotion/media?id=xc4g0c2');
  assert.match(mapped.video.download, /dl=1/);
  assert.match(mapped.video.download, /khaleejtimes-xc4g0c2\.mp4/);
});

test('new media CDNs are allow-listed without opening look-alike hosts', () => {
  for (const host of [
    'vkvd196.okcdn.ru',
    'sun9-1.userapi.com',
    'player.vimeo.com',
    'download-video-ak.vimeocdn.com',
    's2.dmcdn.net',
  ]) {
    assert.equal(isAllowedMediaHost(host), true, host);
  }
  assert.equal(isAllowedMediaHost('okcdn.ru.evil.example'), false);
  assert.equal(isAllowedMediaHost('vimeocdn.com.evil.example'), false);
  assert.equal(isAllowedMediaHost('dmcdn.net.evil.example'), false);
  assert.equal(isVkCdnHost('iv.okcdn.ru'), true);
  assert.equal(isVimeoCdnHost('i.vimeocdn.com'), true);
  assert.equal(isDailymotionCdnHost('vod3.cf.dmcdn.net'), true);
});

test('new tool pages expose the shared UI, SEO markup and full navigation', async () => {
  const toolLinks = [
    '/',
    '/pinterest',
    '/facebook',
    '/threads',
    '/instagram',
    '/vk',
    '/vimeo',
    '/dailymotion',
  ];
  const pages = [
    ['vk.html', '/vk', '/api/vk/resolve', 'vk.css'],
    ['vimeo.html', '/vimeo', '/api/vimeo/resolve', 'vimeo.css'],
    ['dailymotion.html', '/dailymotion', '/api/dailymotion/resolve', 'dailymotion.css'],
  ];

  for (const [file, route, endpoint, css] of pages) {
    const html = await fsp.readFile(path.join(__dirname, '..', 'public', file), 'utf8');
    assert.ok(html.includes(`<link rel="canonical" href="__SITE_ORIGIN__${route}">`), file);
    assert.ok(html.includes(`data-endpoint="${endpoint}"`), file);
    assert.ok(html.includes(`href="${route}" aria-current="page"`), file);
    assert.ok(html.includes('"@type": "FAQPage"'), file);
    assert.ok(html.includes(`/${css}?v=1.5.0`), file);
    assert.ok(html.includes('/video-tool.js?v=1.5.0'), file);
    for (const link of toolLinks) {
      assert.ok(html.includes(`href="${link}"`), `${file} missing ${link}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* Discovery files and AdSense helpers                                 */
/* ------------------------------------------------------------------ */

test('AdSense helpers normalise publisher IDs and build discovery files', () => {
  assert.equal(
    normalizeAdsenseClient('ca-pub-1234567890123456'),
    'ca-pub-1234567890123456'
  );
  assert.equal(
    normalizeAdsenseClient('pub-1234567890123456'),
    'ca-pub-1234567890123456'
  );
  assert.equal(normalizeAdsenseClient(''), '');
  assert.equal(normalizeAdsenseClient('nope'), '');

  // The test process has no ADSENSE_CLIENT, so the file is a placeholder.
  assert.match(buildAdsTxt(), /AdSense is not configured/);

  const robots = buildRobotsTxt('https://fastmediadl.test');
  assert.match(robots, /^User-agent: \*/);
  assert.match(robots, /Disallow: \/api\//);
  assert.match(robots, /Sitemap: https:\/\/fastmediadl\.test\/sitemap\.xml/);

  const sitemap = buildSitemap('https://fastmediadl.test');
  assert.match(sitemap, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/);
  assert.match(sitemap, /<image:loc>https:\/\/fastmediadl\.test\/og-image\.png<\/image:loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/pinterest<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/facebook<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/threads<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/instagram<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/vk<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/vimeo<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/dailymotion<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/fastmediadl\.test\/privacy<\/loc>/);
});

/* ------------------------------------------------------------------ */
/* HTTP surface                                                        */
/* ------------------------------------------------------------------ */

test('HTTP endpoints', async (t) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      })
  );

  // Health (GET + HEAD), any other method is rejected.
  let res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).ok, true);
  assert.ok(res.headers.get('content-security-policy'));

  res = await fetch(`${base}/api/health`, { method: 'HEAD' });
  assert.equal(res.status, 200);

  res = await fetch(`${base}/api/health`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');

  // Resolve: wrong method and missing URL.
  res = await fetch(`${base}/api/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/resolve`);
  assert.equal(res.status, 400);

  // Pinterest page and API surface.
  res = await fetch(`${base}/pinterest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(await res.text(), /Pinterest/);

  res = await fetch(`${base}/pinterest/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);

  res = await fetch(`${base}/api/pinterest/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/pinterest/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/pinterest/resolve?url=${encodeURIComponent(
      'https://example.com/pin/1'
    )}`
  );
  assert.equal(res.status, 400);

  res = await fetch(`${base}/api/pinterest/zip?urls=not-json`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/pinterest/zip?urls=${encodeURIComponent(
      JSON.stringify(['https://example.com/x.jpg'])
    )}`
  );
  assert.equal(res.status, 403);

  const insecure = Array.from(
    { length: 2 },
    (_, i) => `http://i.pinimg.com/736x/aa/bb/cc/${String(i).padStart(32, '0')}.jpg`
  );
  res = await fetch(
    `${base}/api/pinterest/zip?urls=${encodeURIComponent(JSON.stringify(insecure))}`
  );
  assert.equal(res.status, 403);

  const tooMany = Array.from(
    { length: 51 },
    (_, i) =>
      `https://i.pinimg.com/736x/aa/bb/cc/${String(i).padStart(32, '0')}.jpg`
  );
  res = await fetch(
    `${base}/api/pinterest/zip?urls=${encodeURIComponent(JSON.stringify(tooMany))}`
  );
  assert.equal(res.status, 400);

  // Media validation happens before any upstream request.
  res = await fetch(`${base}/api/media`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/media?u=${encodeURIComponent('https://evil.example/x.mp4')}`
  );
  assert.equal(res.status, 403);

  // yt-dlp streams are addressable only through server-issued tokens.
  res = await fetch(`${base}/api/ytdlp/media?t=not-a-token`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type'), /application\/json/);

  res = await fetch(`${base}/api/ytdlp/media?t=not-a-token`, {
    method: 'POST',
  });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');

  // Static files reject non-GET/HEAD with an Allow header.
  res = await fetch(`${base}/`, { method: 'DELETE' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');

  // Static files and 404 hardening.
  res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const homeHtml = await res.text();
  assert.match(homeHtml, new RegExp(`<link rel="canonical" href="${base}/">`));
  assert.match(homeHtml, /TikTok Video Downloader/);
  assert.match(homeHtml, /<meta name="keywords" content="[^"]*tiktok/i);
  assert.match(homeHtml, /"@type":"Organization"/);
  assert.match(homeHtml, /hreflang="x-default"/);
  assert.doesNotMatch(homeHtml, /__SITE_ORIGIN__/);

  res = await fetch(`${base}/pinterest`);
  const pinterestHtml = await res.text();
  assert.match(pinterestHtml, /<meta name="keywords" content="[^"]*pinterest/i);
  assert.match(pinterestHtml, /"@type":"BreadcrumbList"/);
  assert.match(pinterestHtml, /"name":"Pinterest Downloader"/);

  res = await fetch(`${base}/definitely-missing`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('content-security-policy'));

  // Facebook and Threads tools, legal pages, and legacy redirects.
  for (const page of [
    '/facebook',
    '/threads',
    '/instagram',
    '/vk',
    '/vimeo',
    '/dailymotion',
    '/about',
    '/contact',
    '/privacy',
    '/terms',
    '/dmca',
  ]) {
    res = await fetch(`${base}${page}`);
    assert.equal(res.status, 200, page);
    assert.match(res.headers.get('content-type'), /text\/html/, page);
    assert.doesNotMatch(await res.text(), /__SITE_ORIGIN__/, page);
  }

  res = await fetch(`${base}/facebook.html`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/facebook');

  res = await fetch(`${base}/threads.html`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/threads');

  res = await fetch(`${base}/instagram.html`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/instagram');

  res = await fetch(`${base}/site.webmanifest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/manifest\+json/);

  // Crawler and AdSense files.
  res = await fetch(`${base}/robots.txt`);
  assert.equal(res.status, 200);
  const robots = await res.text();
  assert.match(robots, /Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml/);

  res = await fetch(`${base}/sitemap.xml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/xml/);
  const sitemap = await res.text();
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/facebook<\/loc>/);
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/threads<\/loc>/);
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/instagram<\/loc>/);
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/vk<\/loc>/);
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/vimeo<\/loc>/);
  assert.match(sitemap, /<loc>http:\/\/127\.0\.0\.1:\d+\/dailymotion<\/loc>/);
  assert.match(sitemap, /xmlns:image=/);

  res = await fetch(`${base}/ads.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);

  // Facebook API surface validates input before any upstream request.
  res = await fetch(`${base}/api/facebook/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/facebook/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/facebook/resolve?url=${encodeURIComponent(
      'https://example.com/watch/?v=1'
    )}`
  );
  assert.equal(res.status, 400);

  // Threads API surface validates input before any upstream request.
  res = await fetch(`${base}/api/threads/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/threads/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/threads/resolve?url=${encodeURIComponent(
      'https://example.com/@user/post/ABC123'
    )}`
  );
  assert.equal(res.status, 400);

  // Instagram API surface validates input before any upstream request.
  res = await fetch(`${base}/api/instagram/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/instagram/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/instagram/resolve?url=${encodeURIComponent(
      'https://example.com/p/ABC123'
    )}`
  );
  assert.equal(res.status, 400);

  // VK API surface validates input before any upstream request.
  res = await fetch(`${base}/api/vk/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/vk/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/vk/resolve?url=${encodeURIComponent('https://example.com/video-1_2')}`
  );
  assert.equal(res.status, 400);

  // Vimeo API surface validates input before any upstream request.
  res = await fetch(`${base}/api/vimeo/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/vimeo/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/vimeo/resolve?url=${encodeURIComponent('https://example.com/123456789')}`
  );
  assert.equal(res.status, 400);

  // Dailymotion API surface validates input before touching the CDN.
  res = await fetch(`${base}/api/dailymotion/resolve`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');

  res = await fetch(`${base}/api/dailymotion/resolve`);
  assert.equal(res.status, 400);

  res = await fetch(
    `${base}/api/dailymotion/resolve?url=${encodeURIComponent('https://example.com/video/xc4g0c2')}`
  );
  assert.equal(res.status, 400);

  res = await fetch(`${base}/api/dailymotion/media`);
  assert.equal(res.status, 400);

  res = await fetch(`${base}/api/dailymotion/media`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');

  res = await fetch(`${base}/api/dailymotion/media?id=bad!`);
  assert.equal(res.status, 400);

  res = await fetch(`${base}/vk.html`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/vk');

  res = await fetch(`${base}/vimeo.html`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/vimeo');

  res = await fetch(`${base}/dailymotion.html`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/dailymotion');

  // Path traversal stays inside public/.
  res = await fetch(`${base}/%2e%2e%2fpackage.json`);
  assert.equal(res.status, 404);
});
