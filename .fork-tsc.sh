#!/usr/bin/env bash
mkdir -p .verify
for p in packages/contracts packages/shared packages/client-runtime packages/provider-core apps/server apps/web apps/mobile apps/desktop; do
  n=$(echo $p | tr / -)
  (cd $p && node_modules/.bin/tsc --noEmit -p .) > .verify/tsc-$n.log 2>&1; echo "tsc $p exit $?"
done
(cd apps/web && ls node_modules/.bin | grep -i -E 'tsr|router') > .verify/routes.log 2>&1
