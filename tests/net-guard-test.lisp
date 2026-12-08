(in-package #:compute-backend-unkernel/tests)

;;; #3: host/net-guard.mjs, the guard in front of directBackend() for :network
;;; :allow. Every OS with Node 24+ (pure: the module imports no unkernel); the
;;; live law (a guest cannot reach the host through its LAN address) is in
;;; isolation-test.lisp.

(defun node-major ()
  "The major version of `node` on PATH, or NIL."
  (handler-case
      (multiple-value-bind (code out)
          (pp:run '("node" "--version") :output :string :error-output nil)
        (and (eql code 0)
             (parse-integer out :start (min 1 (length out)) :junk-allowed t)))
    (error () nil)))

(defun node-eval (script)
  "Run SCRIPT (an ES module, net-guard.mjs importable as ./net-guard.mjs) in host/ → stdout."
  (multiple-value-bind (code out err)
      (pp:run (list "node" "--input-type=module" "-e" script)
              :directory (host-directory) :output :string :error-output :string)
    (unless (eql code 0) (error "node failed (~a): ~a" code err))
    out))

(defparameter *guard-cases*
  '(("127.0.0.1" t) ("127.1.2.3" t) ("0.0.0.0" t) ("169.254.169.254" t)
    ("::1" t) ("::" t) ("fe80::1" t) ("::ffff:127.0.0.1" t) ("::ffff:7f00:1" t)
    ("224.0.0.1" t) ("255.255.255.255" t) ("example.com" t)
    ("192.0.2.10" t)                    ; an "own" address in the test
    ("2001:db8::10" t)                  ; an "own" IPv6 address in the test
    ("::ffff:192.0.2.10" t)             ; the own address, IPv4-mapped
    ("1.1.1.1" nil) ("93.184.215.14" nil) ("2606:4700::1111" nil) ("10.0.2.2" nil))
  "(host refused-p) for refusal(host, own) with own = 192.0.2.10, 2001:db8::10.")

(deftest net-guard-refusals
  (if (not (and (node-major) (>= (node-major) 24)))
      (skip "Node 24+ is not on PATH")
      (let* ((out (node-eval
                   (format nil "import { refusal } from './net-guard.mjs';
const own = ['192.0.2.10', '2001:db8:0:0:0:0:0:10'];
for (const h of [~{'~a'~^, ~}]) console.log(refusal(h, own) === null ? 'allow' : 'refuse');"
                           (mapcar #'first *guard-cases*))))
             (got (uiop:split-string (string-right-trim '(#\Newline) out) :separator '(#\Newline))))
        (loop for (host refused) in *guard-cases*
              for answer in got
              do (ok (equal answer (if refused "refuse" "allow"))
                     (format nil "~a → ~a" host (if refused "refused" "allowed")))))))

(deftest net-guard-wraps-the-backend
  (if (not (and (node-major) (>= (node-major) 24)))
      (skip "Node 24+ is not on PATH")
      (let ((out (node-eval "import { guardedBackend } from './net-guard.mjs';
const calls = [];
const inner = { connect: (a) => { calls.push(a.host); return { inner: true }; },
                lookup: async (n) => ['1.2.3.4'], close: () => calls.push('close') };
const g = guardedBackend(inner, { own: () => ['192.0.2.10'] });
const closed = new Promise((resolve) => g.connect({ host: '192.0.2.10', port: 80 },
  { onConnect: () => resolve('connected'), onData() {}, onEnd() {}, onDrain() {},
    onClose: (e) => resolve(e && e.code) }));
const passed = g.connect({ host: '1.1.1.1', port: 80 }, {});
console.log(await closed, passed.inner === true, calls.join(','), (await g.lookup('x')).join());
g.close(); console.log(calls.join(','));")))
        (ok (equal (format nil "ECONNREFUSED true 1.1.1.1 1.2.3.4~%1.1.1.1,close~%") out)
            "a refused host closes with ECONNREFUSED; the rest pass through"))))
