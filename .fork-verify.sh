#!/usr/bin/env bash
# Fork rebase verification (temporary, not committed).
unset T3CODE_UNSAFE_NO_AUTH
export CI=true
mkdir -p .verify
pnpm install --no-frozen-lockfile > .verify/install.log 2>&1; echo "install exit $?"
(cd apps/web && (node_modules/.bin/tsr generate || npx --no-install tsr generate)) > .verify/routes.log 2>&1; echo "routes exit $?"
for p in packages/contracts packages/shared packages/client-runtime packages/provider-core apps/server apps/web apps/mobile apps/desktop; do
  n=$(echo $p | tr / -)
  (cd $p && ../../node_modules/.bin/tsc --noEmit -p .) > .verify/tsc-$n.log 2>&1; echo "tsc $p exit $?"
done
for p in packages/contracts packages/shared packages/client-runtime packages/provider-core apps/server apps/web apps/mobile apps/desktop; do
  n=$(echo $p | tr / -)
  (cd $p && timeout 40m pnpm run test) > .verify/test-$n.log 2>&1; echo "test $p exit $?"
done
