# Changelog

## [2.2.6](https://github.com/coolguy1333/Fantasy-FRC-v2/compare/v2.2.5...v2.2.6) (2026-12-21)


### Bug Fixes

* bugs, security weaknesses and layout glitches found in a full review ([8e54fe0](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/8e54fe0acc03a033960c575f95cdc8b81d777fbb))
* close the hidden-pick guessing oracle and harden codes and feedback ([94e4548](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/94e454899834f7c0d2a5304c00c427530b889552))
* count only picked playoff games as finished picks without changing grading ([358418a](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/358418ae7bafa4b864efc76efabfdeb630b5db74))
* layout and spacing glitches across the site ([51626fe](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/51626fefd8c5c31ab128b2a4e043fb968bb7ed72))
* scoring, sync and admin pick bugs found in review ([b208fe4](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/b208fe4771b75fae90c1c7aeb462437c682052b3))

## [2.2.5](https://github.com/coolguy1333/Fantasy-FRC-v2/compare/v2.2.4...v2.2.5) (2026-12-15)


### Bug Fixes

* remove owner-specific setup details ([5513d07](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/5513d073afb8bfca5d3e5fd14a5ae97429768ea3))
* remove owner-specific setup details ([ae948d6](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/ae948d622f490a2333a736666e773b5e52f92562))

## [2.2.4](https://github.com/coolguy1333/Fantasy-FRC-v2/compare/v2.2.3...v2.2.4) (2026-12-14)


### Bug Fixes

* replace personal email with routing address ([d68298c](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/d68298cb4062ea4a308d452c742e6b20da632a94))
* replace personal email with routing address ([b3fdc54](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/b3fdc54b92360391dbe3b47d19ddc60e6374830c))

## [2.2.3](https://github.com/coolguy1333/Fantasy-FRC-v2/compare/v2.2.2...v2.2.3) (2026-12-05)


### Bug Fixes

* close team-limit and admin-list gaps, normalise TBA event keys ([3b237e4](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/3b237e44d87421d9daf83375a480c784832e8d98))
* close team-limit and admin-list gaps, normalise TBA event keys ([f81f0b6](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/f81f0b6c06a16a429417d274641c75887e56bea3))

## [2.2.2](https://github.com/coolguy1333/Fantasy-FRC-v2/compare/v2.2.1...v2.2.2) (2026-11-30)


### Bug Fixes

* rate limit IPv6 visitors per /64 so rotating addresses doesn't help ([537ab1d](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/537ab1d2b35ba1909a4c16d9f546438768f2741a))
* show Final 3 as not needed once the finals are decided ([efe0427](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/efe0427abe8ead045d03da2f63cdf31a4e87cf7a))
* stop listing TRUST_PROXY in webmanager.json so WebManager can update ([030b63f](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/030b63f71afebd15a6194e376c65fe84506c6d40))
* unblock WebManager updates, show Final 3 as not needed, IPv6 rate limits ([409e6c3](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/409e6c37299d935a4441829ff6e865f46689a020))

## [2.2.1](https://github.com/coolguy1333/Fantasy-FRC-v2/compare/v2.2.0...v2.2.1) (2026-11-30)


### Bug Fixes

* data limits, private picks until lock, lock rules, server team codes, proxy IPs ([27f410f](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/27f410f19c0346cf21bdd2b12b1187768a765ce6))
* hide other players' picks on matches that haven't locked ([40ed326](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/40ed3268952d4143d1e64753ca17b9b0f1af2213))
* limit saved data's size and shape, keep picks private until lock ([40ed326](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/40ed3268952d4143d1e64753ca17b9b0f1af2213))
* lock matches that have started or are next up with no time ([4c34a3f](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/4c34a3f1edaa01189b0a5b426108e14de850cb29))
* make team codes on the server and stop confirming guessed codes ([40ed326](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/40ed3268952d4143d1e64753ca17b9b0f1af2213))
* make the Docker image listen on the port it exposes ([90aa1ea](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/90aa1ea3cb3c4d9419d0e7552cd8497236737853))
* rate limit by the right client IP behind more proxies or Cloudflare ([8709040](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/8709040c34846a7caecf2cff8682f919d4af5524))
* wait for startup log lines in tests instead of racing them ([4085c94](https://github.com/coolguy1333/Fantasy-FRC-v2/commit/4085c942f5237fda5d232e67da94f1d8403ab6ae))
