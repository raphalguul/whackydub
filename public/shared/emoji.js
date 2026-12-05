function emojiToSrc(emoji) {
  // Check for custom emoji first (case-insensitive key lookup)
  if (window.customEmojiMap) {
    const key = String(emoji).toLowerCase();
    const custom = window.customEmojiMap[key];
    if (custom && custom.url) {
      return custom.url;
    }
  }
  var codepoints = Array.from(emoji, function(c) {
    var cp = c.codePointAt(0);
    return cp === 0xFE0F ? null : cp.toString(16);
  }).filter(Boolean).join('-');
  return '/emoji/' + codepoints + '.svg';
}

var _emojiRe;
try {
  _emojiRe = new RegExp('\\p{RGI_Emoji}', 'gu');
} catch (e) {
  _emojiRe = new RegExp('[\\u{1F000}-\\u{1FAFF}\\u{2600}-\\u{27BF}\\u{2300}-\\u{23FF}\\u{2B00}-\\u{2BFF}\\u{FE0F}\\u{200D}]+', 'gu');
}

function emojiToImg(text, className, fixedSize) {
  if (!text) return text;
  className = className || 'emoji-img';
  return String(text).replace(_emojiRe, function(match) {
    return emojiToImgNode(match, className, fixedSize).outerHTML;
  });
}

function emojiToImgNode(emoji, className, fixedSize) {
  className = className || 'emoji-img';
  var src = emojiToSrc(emoji);
  var img = document.createElement('img');
  img.className = className;
  img.src = src;
  img.alt = emoji;
  if (fixedSize) {
    img.width = fixedSize;
    img.height = fixedSize;
  }
  if (src.indexOf('-fe0f.svg') === -1) {
    img.onerror = function() {
      if (this.src.indexOf('-fe0f.svg') === -1) {
        this.onerror = function() {
          if (this.parentNode) {
            this.parentNode.replaceChild(document.createTextNode(this.alt), this);
          }
        };
        this.src = this.src.replace(/\.svg$/, '-fe0f.svg');
      }
    };
  }
  return img;
}

function emojiToImgStr(emoji, className, fixedSize) {
  return emojiToImgNode(emoji, className, fixedSize).outerHTML;
}

// ── Secret-emoji eligibility ──────────────────────────────────────────────
// Mirror of `isEmojiEligible` in game/GameState.js, so the lobby picker can
// hide secret emojis the player isn't eligible for (the server independently
// enforces the same rule in GameState.claimEmoji). Custom entries arrive with
// their match fragments already computed (`info.secretNames`), so only the
// builtin unicode table has to live here — test-emoji-secrets.js loads this
// file and asserts it agrees with the server implementation.
// Secrets are cumulative: a custom secret ADDS an option for its audience and
// never replaces the builtin unicode one.

var WD_BUILTIN_EMOJI_SECRET_NAMES = {
  '😎': ['boi'],
  '🍑': ['kimbo', 'pussy', 'fatpussy'],
  '🦖': ['dib'],
  '🐀': ['agwitch'],
  '🐸': ['frog'],
  '💀': ['duke'],
};

function wdNameMatchesAny(name, names) {
  var n = String(name == null ? '' : name).toLowerCase();
  for (var i = 0; i < names.length; i++) {
    if (n.indexOf(String(names[i]).toLowerCase()) !== -1) return true;
  }
  return false;
}

function isEmojiEligible(name, emoji, customEmojiMap) {
  var map = customEmojiMap;
  if (!map && typeof window !== 'undefined') map = window.customEmojiMap;
  var builtin = WD_BUILTIN_EMOJI_SECRET_NAMES[String(emoji)];
  if (builtin) return wdNameMatchesAny(name, builtin);
  var info = map && map[String(emoji).toLowerCase()];
  if (info && info.secretNames && info.secretNames.length) {
    return wdNameMatchesAny(name, info.secretNames);
  }
  return true;
}
