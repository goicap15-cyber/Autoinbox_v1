(function () {
  // 1. Mobile Navigation Drawer
  var toggle = document.getElementById('menuToggle');
  var mobileNav = document.getElementById('mobileNav');
  if (toggle && mobileNav) {
    function closeMenu() {
      toggle.classList.remove('open');
      mobileNav.classList.remove('open');
      toggle.setAttribute('aria-expanded', 'false');
      mobileNav.setAttribute('aria-hidden', 'true');
      document.body.style.overflow = '';
    }
    toggle.addEventListener('click', function () {
      var isOpen = mobileNav.classList.contains('open');
      if (isOpen) {
        closeMenu();
      } else {
        toggle.classList.add('open');
        mobileNav.classList.add('open');
        toggle.setAttribute('aria-expanded', 'true');
        mobileNav.setAttribute('aria-hidden', 'false');
        document.body.style.overflow = 'hidden';
      }
    });
    mobileNav.querySelectorAll('a').forEach(function (link) {
      link.addEventListener('click', closeMenu);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && mobileNav.classList.contains('open')) closeMenu();
    });
  }

  // 2. Smooth Exclusive Mobile Accordions
  var accPairs = [
    ['mobileAboutToggle', 'mobileAboutSublinks'],
    ['mobileClientToggle', 'mobileClientSublinks'],
    ['mobileFeatToggle', 'mobileFeatSublinks'],
    ['mobileGuideToggle', 'mobileGuideSublinks'],
    ['mobilePriceToggle', 'mobilePriceSublinks']
  ];
  accPairs.forEach(function (pair) {
    var btn = document.getElementById(pair[0]);
    var sub = document.getElementById(pair[1]);
    if (!btn || !sub) return;
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var willOpen = !sub.classList.contains('open');
      // Smoothly collapse other open accordions
      accPairs.forEach(function (other) {
        if (other[0] === pair[0]) return;
        var ob = document.getElementById(other[0]);
        var os = document.getElementById(other[1]);
        if (ob) ob.classList.remove('open');
        if (os) os.classList.remove('open');
      });
      btn.classList.toggle('open', willOpen);
      sub.classList.toggle('open', willOpen);
    });
  });

  // 3. Fallback when opened directly via file:// protocol
  if (window.location.protocol === 'file:') {
    document.querySelectorAll('a[href^="/"]').forEach(function (a) {
      var href = a.getAttribute('href');
      if (href === '/') {
        a.setAttribute('href', 'index.html');
      } else if (href.indexOf('/#') === 0) {
        a.setAttribute('href', 'index.html' + href.slice(1));
      } else if (/^\/(ve-easychat|bao-mat-du-lieu|hop-nhat-page-nick|hieu-nang-automation|shop-ban-le-tmdt|doanh-nghiep-dich-vu|doi-ngu-profile-seeding|chu-doanh-nghiep-quan-ly|doi-tac-thuong-hieu|danh-gia-khach-hang|loi-ich-khach-hang|tinh-nang|hoi-thoai-tap-trung|tu-dong-lay-so|tim-kiem-toan-van|chien-dich-gui-hang-loat|dual-ai-chatbot|easychat-mobile|huong-dan|goi-spam-tin-nhan|goi-dong-bo-page|goi-dong-bo-nick|goi-full-combo|lien-he|dieu-khoan-su-dung|chinh-sach-bao-mat)$/.test(href)) {
        a.setAttribute('href', href.slice(1) + '.html');
      }
    });
  }

  // 4. Floating Contact Dock (Zalo, Điện thoại, Telegram, Messenger) — Dynamic from Admin Settings
  if (!document.getElementById('easychatFabDock')) {
    var DEFAULT_CONTACT_CFG = {
      phone: { enabled: true, number: '0976347697', label: 'Gọi Hotline: 0976.347.697' },
      zalo: { enabled: true, url: 'https://zalo.me/0976347697', label: 'Chat Zalo ngay' },
      telegram: { enabled: true, url: 'https://t.me/ADSUP_SUPPORT', label: 'Tư vấn báo giá' },
      messenger: { enabled: false, url: '', label: 'Chat Facebook Messenger' }
    };

    var escHtml = function (s) {
      return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };

    var extractZaloPhone = function (url) {
      var str = String(url || '').trim();
      var m = str.match(/^https?:\/\/(?:www\.)?zalo\.me\/(\d{8,15})\/?$/i) ||
              str.match(/^https?:\/\/chat\.zalo\.me\/\?phone=(\d{8,15})/i) ||
              str.match(/^(\d{8,15})$/);
      return m ? m[1] : '';
    };

    var openSmartZalo = function (zaloUrl) {
      var phone = extractZaloPhone(zaloUrl);
      if (!phone) {
        window.open(zaloUrl, '_blank', 'noopener,noreferrer');
        return;
      }

      var ua = navigator.userAgent || '';
      var isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
      var deepLink = 'zalo://conversation?phone=' + phone;
      var webFallback = isMobile
        ? ('https://zalo.me/' + phone)
        : ('https://chat.zalo.me/?phone=' + phone);

      var appOpened = false;
      var cleanup = function () {
        window.removeEventListener('blur', onLeave);
        window.removeEventListener('pagehide', onLeave);
        document.removeEventListener('visibilitychange', onVisChange);
      };
      var onLeave = function () {
        appOpened = true;
        clearTimeout(timer);
        cleanup();
      };
      var onVisChange = function () {
        if (document.hidden) onLeave();
      };

      window.addEventListener('blur', onLeave);
      window.addEventListener('pagehide', onLeave);
      document.addEventListener('visibilitychange', onVisChange);

      var timer = setTimeout(function () {
        cleanup();
        if (!appOpened && !document.hidden) {
          if (isMobile) {
            window.location.href = webFallback;
          } else {
            var win = window.open(webFallback, '_blank', 'noopener,noreferrer');
            if (!win) window.location.href = webFallback;
          }
        }
      }, 1500);

      // Kích hoạt Zalo PC (Desktop) hoặc Zalo App (Mobile)
      window.location.href = deepLink;
    };

    var dock = document.createElement('div');
    dock.id = 'easychatFabDock';
    dock.className = 'fab-dock';
    dock.setAttribute('aria-label', 'Kênh liên hệ nhanh');
    document.body.appendChild(dock);

    var renderDock = function (cfg) {
      if (!cfg) cfg = DEFAULT_CONTACT_CFG;
      var html = '';

      if (cfg.zalo && cfg.zalo.enabled && cfg.zalo.url) {
        var zLabel = escHtml(cfg.zalo.label || 'Chat Zalo ngay');
        html +=
          '<a href="' + escHtml(cfg.zalo.url) + '" data-zalo-smart="' + escHtml(cfg.zalo.url) + '" target="_blank" rel="noopener noreferrer" class="fab-btn fab-zalo" aria-label="' + zLabel + '">' +
            '<span class="fab-tooltip">' + zLabel + '</span>' +
            '<span style="font-weight:800;font-size:13px;letter-spacing:-0.03em;line-height:1;">Zalo</span>' +
          '</a>';
      }

      if (cfg.telegram && cfg.telegram.enabled && cfg.telegram.url) {
        var tLabel = escHtml(cfg.telegram.label || 'Chat Telegram ngay');
        html +=
          '<a href="' + escHtml(cfg.telegram.url) + '" target="_blank" rel="noopener noreferrer" class="fab-btn fab-telegram" aria-label="' + tLabel + '">' +
            '<span class="fab-tooltip">' + tLabel + '</span>' +
            '<svg width="23" height="23" viewBox="0 0 24 24" fill="currentColor"><path d="M9.04 15.31l-.38 5.32c.54 0 .78-.23 1.06-.5l2.55-2.44 5.28 3.87c.97.53 1.66.25 1.92-.89L22.9 4.02c.31-1.42-.51-1.98-1.45-1.63L2.7 9.62c-1.39.54-1.37 1.32-.24 1.67l4.69 1.46L18.2 6.18c.51-.34.98-.15.6.19L9.04 15.31z"/></svg>' +
          '</a>';
      }

      if (cfg.phone && cfg.phone.enabled && cfg.phone.number) {
        var pDigits = String(cfg.phone.number).replace(/[^\d+]/g, '');
        var pLabel = escHtml(cfg.phone.label || ('Gọi Hotline: ' + cfg.phone.number));
        if (pDigits) {
          html +=
            '<a href="tel:' + escHtml(pDigits) + '" class="fab-btn fab-phone" aria-label="' + pLabel + '">' +
              '<span class="fab-tooltip">' + pLabel + '</span>' +
              '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>' +
            '</a>';
        }
      }

      if (cfg.messenger && cfg.messenger.enabled && cfg.messenger.url) {
        var mLabel = escHtml(cfg.messenger.label || 'Chat Facebook Messenger');
        html +=
          '<a href="' + escHtml(cfg.messenger.url) + '" target="_blank" rel="noopener noreferrer" class="fab-btn fab-messenger" aria-label="' + mLabel + '">' +
            '<span class="fab-tooltip">' + mLabel + '</span>' +
            '<svg width="23" height="23" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.14 2 11.25c0 2.91 1.45 5.51 3.72 7.21V22l3.4-1.87c.91.25 1.87.38 2.88.38 5.52 0 10-4.14 10-9.25S17.52 2 12 2zm1.07 12.44l-2.55-2.72-4.97 2.72 5.47-5.8 2.61 2.72 4.91-2.72-5.47 5.8z"/></svg>' +
          '</a>';
      }

      dock.innerHTML = html;
      dock.style.display = html ? 'flex' : 'none';

      var zaloBtn = dock.querySelector('a[data-zalo-smart]');
      if (zaloBtn) {
        zaloBtn.addEventListener('click', function (e) {
          var targetUrl = zaloBtn.getAttribute('data-zalo-smart') || zaloBtn.getAttribute('href');
          if (extractZaloPhone(targetUrl)) {
            e.preventDefault();
            openSmartZalo(targetUrl);
          }
        });
      }
    };

    renderDock(DEFAULT_CONTACT_CFG);

    if ((location.protocol === 'http:' || location.protocol === 'https:') && typeof fetch === 'function') {
      fetch('/api/public/contact-config', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (res) {
          var cfg = res && (res.data || res.contact);
          if (cfg) renderDock(cfg);
        })
        .catch(function () {});
    }
  }

  // Mobile Swipe Pagination Dots for Card Carousels (.grid-2/.grid-3/.grid-4)
  (function initMobileCardSwipeDots() {
    function run() {
      var grids = Array.prototype.slice.call(
        document.querySelectorAll('.grid-2, .grid-3, .grid-4, .role-grid, .fg-grid, .fg-shots, .cmp-table tbody')
      );
      grids.forEach(function (grid) {
        var cards = Array.prototype.slice.call(grid.children).filter(function (el) {
          return (
            el.classList.contains('card') ||
            el.classList.contains('role-card') ||
            el.classList.contains('fg-card') ||
            el.classList.contains('fg-shot') ||
            el.tagName === 'TR'
          );
        });
        if (cards.length < 2) return;

        var dotsWrap = document.createElement('div');
        dotsWrap.className = 'swipe-dots';
        dotsWrap.setAttribute('aria-hidden', 'true');

        var currentIdx = 0;
        var pausedUntil = 0;
        var isTouching = false;
        var isInView = true;

        var getCardTargetLeft = function (card) {
          var padLeft = parseFloat(window.getComputedStyle(grid).paddingLeft) || 0;
          var gRect = grid.getBoundingClientRect();
          var cRect = card.getBoundingClientRect();
          return Math.max(0, grid.scrollLeft + (cRect.left - gRect.left) - padLeft);
        };

        var dots = cards.map(function (card, idx) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'swipe-dot' + (idx === 0 ? ' active' : '');
          btn.addEventListener('click', function () {
            currentIdx = idx;
            pausedUntil = Date.now() + 5000;
            grid.scrollTo({ left: getCardTargetLeft(card), behavior: 'smooth' });
          });
          dotsWrap.appendChild(btn);
          return btn;
        });

        var anchor = grid.tagName === 'TBODY' ? (grid.closest('.cmp-wrap') || grid.parentElement) : grid;
        anchor.insertAdjacentElement('afterend', dotsWrap);

        var rafId = null;
        grid.addEventListener('scroll', function () {
          if (rafId) return;
          rafId = requestAnimationFrame(function () {
            rafId = null;
            var gRect = grid.getBoundingClientRect();
            var gCenter = gRect.left + gRect.width / 2;
            var bestIdx = 0;
            var bestDist = Infinity;
            cards.forEach(function (card, idx) {
              var cRect = card.getBoundingClientRect();
              var cCenter = cRect.left + cRect.width / 2;
              var dist = Math.abs(cCenter - gCenter);
              if (dist < bestDist) {
                bestDist = dist;
                bestIdx = idx;
              }
            });
            currentIdx = bestIdx;
            dots.forEach(function (d, i) { d.classList.toggle('active', i === bestIdx); });
          });
        }, { passive: true });

        // Smooth Auto-Slide on Mobile (pauses on touch/click, resumes cleanly)
        var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (!reduceMotion && grid.tagName !== 'TBODY') {
          var pauseInteraction = function () {
            isTouching = true;
            pausedUntil = Date.now() + 5500;
          };
          var resumeInteraction = function () {
            isTouching = false;
            pausedUntil = Date.now() + 4500;
          };
          grid.addEventListener('touchstart', pauseInteraction, { passive: true });
          grid.addEventListener('touchend', resumeInteraction, { passive: true });
          grid.addEventListener('touchcancel', resumeInteraction, { passive: true });
          grid.addEventListener('pointerdown', pauseInteraction, { passive: true });
          grid.addEventListener('pointerup', resumeInteraction, { passive: true });

          if ('IntersectionObserver' in window) {
            var io = new IntersectionObserver(function (entries) {
              entries.forEach(function (entry) { isInView = entry.isIntersecting; });
            }, { threshold: 0.25 });
            io.observe(grid);
          }

          setInterval(function () {
            if (document.hidden || isTouching || !isInView) return;
            if (Date.now() < pausedUntil) return;
            if (window.innerWidth > 768) return;
            if (grid.scrollWidth <= grid.clientWidth + 10) return;

            var nextIdx = (currentIdx + 1) % cards.length;
            currentIdx = nextIdx;
            var targetCard = cards[nextIdx];
            if (targetCard) {
              grid.scrollTo({ left: getCardTargetLeft(targetCard), behavior: 'smooth' });
              dots.forEach(function (d, i) { d.classList.toggle('active', i === nextIdx); });
            }
          }, 3600);
        }
      });
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', run);
    } else {
      run();
    }
  })();
})();
