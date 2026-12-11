// The reply streams in word by word, as it does in the plugin's panel, then the line it
// filed lands in the note. Without JavaScript, or with reduced motion, all of it simply shows.
(function () {
  var reply = document.querySelector('[data-stream]');
  var note = document.querySelector('.note');
  if (!reply || !note) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var words = reply.textContent.trim().split(/\s+/);
  reply.setAttribute('aria-label', words.join(' '));
  reply.textContent = '';
  var step = 70;
  words.forEach(function (word, i) {
    var span = document.createElement('span');
    span.className = 'w';
    span.setAttribute('aria-hidden', 'true');
    span.style.setProperty('--d', i * step + 'ms');
    span.textContent = word;
    reply.appendChild(span);
    if (i < words.length - 1) reply.appendChild(document.createTextNode(' '));
  });

  var started = false;
  function start() {
    if (started) return;
    started = true;
    reply.classList.add('go');
    window.setTimeout(function () { note.classList.add('landed'); }, words.length * step + 400);
  }
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) { start(); io.disconnect(); }
    }, { threshold: 0.15 });
    io.observe(reply);
  } else {
    start();
  }
})();
