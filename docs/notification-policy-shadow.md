# 알림 필터 실측 관측

## 운영 경계

`notification-policy-shadow`는 운영 백엔드와 **별도 컨테이너**로 실행합니다.
기존 이미지의 Node 24와 내장 `node:sqlite`를 사용하며, 후보 정책과 필요한
consultation helper만 CLI에 묶습니다. Nest bootstrap이나 전송 서비스는 로드하지 않습니다.
후보 정책을 운영 알림 경로에 적용하거나 backend main을 병합하는 작업이 아닙니다.

- 운영 SQLite 볼륨은 디렉터리 전체를 read-only로 마운트해 WAL을 함께 읽습니다.
  SQLite 연결도 read-only/query-only입니다. 설정·이벤트·원문·발송 큐는 쓰지 않습니다.
- 네트워크는 `none`, root filesystem은 read-only이며 capabilities를 제거합니다.
  기존 백엔드의 비특권 UID/GID로 실행합니다. CPU 0.25개, 메모리 384 MiB,
  PID 64개로 제한하고 Docker 로그는 5 MiB씩 3개만 유지합니다.
  SQLite 집계 정렬에는 32 MiB의 비실행 임시 RAM filesystem을 제공합니다.
- 증거는 별도 비공개 디렉터리에 저장하며, DB/WAL 합계 2 GiB를 넘으면 수집을
  보류하고 오류를 표시합니다. 원래 증거를 자동 삭제하지 않습니다.
- 재부팅 후에는 Docker의 `unless-stopped` 정책으로 재시작합니다.
  기존 서비스·Compose 설정·필터 후보를 변경하는 재시작은 수행하지 않습니다.

## 관측 단위와 누락 방지

처음 연결한 시점의 최대 event ID를 고정합니다. 그 이전은 historical baseline,
이후는 prospective cohort입니다. 과거 자료의 억제율을 새 운영 관측 수치와 합치지 않습니다.

event ID 오름차순으로 100개씩 읽고 읽기 트랜잭션을 닫은 후 판단합니다.
공지별 이전 snapshot은 이벤트 detail로만 재구성합니다. 현재 archive 값을 과거 입력으로
대체하지 않습니다. 원래 source 제외를 구분하되, 당시 런 단위 suppression이나 실제
수신자·provider 응답은 복구하지 않으므로 **실제 발송 감소율이 아닌 반사실적 이벤트 판단**입니다.

각 결정, 공지별 상태, cursor를 하나의 별도 SQLite 트랜잭션으로 커밋합니다.
중간 실패는 모두 롤백하며, event ID의 합법적인 빈 번호는 허용하되 공지별
height/prev-hash 불연속, detail 누락·중복, source 교체·역행은 보류합니다.
후보 bundle SHA가 바뀌면 기본적으로 기존 증거의 재개를 거부합니다. 아래 명시적
관측기 업그레이드만 정책 동일성과 전체 결정 재생을 검증한 복사본에 허용합니다.
실제 정책 파일과 helper의 해시, 후보 Git SHA도 전송 manifest에 남깁니다.

backlog가 있으면 50 ms 간격으로 다음 작은 페이지를 처리합니다. 따라잡은 뒤에는
60초마다 확인합니다. 5,000건마다 backfill 진행 상황을 기록하며 따라잡은 뒤에는
매 poll마다 `report.json`과 검토 큐를 원자적으로 갱신합니다.

## 판단 기준

초기 기준은 다음과 같습니다. 충족해도 자동 병합하지 않고 독립 검토 대상으로만 올립니다.

1. 관측 기간 7일 이상, prospective eligible 이벤트 1,000건 이상.
2. event hash를 고정 seed로 해싱해 선택한 두 prospective 표본을 **각각 300건** 검토합니다.
   - `event_suppression`: 이벤트 전체를 알림에서 제외한 경우.
   - `digest_projection`: 알림은 유지하지만 변경 필드 일부를 digest에서 제외한 경우.
   - 두 집단을 합산하거나 historical 표본으로 대신하지 않습니다. 한 이벤트에서
     제외한 필드 전체를 검토한 뒤 그 이벤트에 하나의 판정을 남깁니다.
3. 중요 변경 누락 0건, 불확실 판정 0건, 기계적 불변식 위반 0건.
4. cursor가 현재 high-water와 일치하고 마지막 정상 heartbeat가 5분 이내.

300건 모두 문제가 없을 때만 0회 누락의 단측 95% 상한
`1 - 0.05 ** (1 / 300)`(약 0.994%)을 표시합니다. 도메인 판정이 정확하다는
가정하의 표본 통계이며 법률상 중요 변경의 완전성을 증명하지 않습니다.
각 상한은 해당 집단의 이벤트 단위 누락 위험만 나타냅니다. 여러 필드를 독립 표본으로
세거나 두 상한을 전체 정책의 통합 정확도로 해석하지 않습니다. historical 검토는
prospective 검토 수에 포함하지 않지만, 어느 집단에서든 확인한 중요 변경 누락이나
불확실 판정은 HOLD 사유입니다. 검토하지 않은 신규 표본에는 상한을 표시하지 않습니다.

`digestProjection.groups`는 historical/prospective별 혼합 이벤트 수와 입력·노출·제외
필드 수를 제공합니다. `omittedFieldCounts`는 전체 억제(`deliver=0`)와 digest 부분 제외
(`deliver=1`)를 구분해 필드·판정 종류·이유별 건수를 제공합니다. 예를 들어 내용 변경은
유지하면서 제목의 공백 변경만 감춘 사례도 별도 평가 대상입니다. 기존 `groups`와
전체 억제 표본 통계는 유지합니다. 이 수치는 실제 발송 digest의 개수나 수신 성공률이
아니라 동일한 `visibleFields` 계약에 대한 반사실적 필드 선별 결과입니다.
관측 시계열에는 종료·재개·삭제·복구·기간/번호 변경·참여 기회 생성의 실제 발생 여부와
정책 판단 비용도 별도로 표시합니다. 희귀 상태 전환의 미관측은 기존 회귀 테스트로
대체됐다고 간주하지 말고 최종 검토에서 남은 커버리지로 확인합니다.

`HOLD`는 관측/검토가 충분하지 않거나 이상이 있다는 뜻입니다.
`READY_FOR_INDEPENDENT_REVIEW`는 최종 독립 검토를 시작할 수 있다는 뜻이지
병합·배포 승인이나 실제 provider 전달 성공을 뜻하지 않습니다.

## 실행과 조회

소스는 `scripts/notification-policy-shadow.ts`이며 양쪽 TypeScript 검사에 포함됩니다.
기존 설치된 esbuild로 CommonJS Node bundle을 만들어 전송합니다. 예:

```bash
../frontend/node_modules/.bin/esbuild scripts/notification-policy-shadow.ts \
  --bundle --platform=node --target=node24 --format=cjs --outfile=observer.cjs
```

`observer.cjs`, source manifest, `SHA256SUMS`를 전송한 디렉터리에서
`scripts/install-notification-shadow.sh /root/lawcast/_workspace/notification-policy-shadow/<run>`을
실행합니다. 기존 observer가 있으면 덮어쓰지 않습니다. 정확한 실행 디렉터리와
초기 실측 결과는 작업 검증 기록을 기준으로 확인합니다.
중지한 observer의 evidence를 복사해 재개할 때에는 같은 bundle SHA인지를 먼저
검사합니다. 임의의 새 후보로 기존 관측 기간이나 표본을 이어 붙이지 않습니다.

```bash
docker inspect --format '{{.State.Status}} {{.State.Health.Status}}' lawcast-notification-shadow
docker logs --tail 5 lawcast-notification-shadow
cat <run>/evidence/report.json
```

다음 네 파일에 집단·시점별 무작위 표본을 분리합니다.

| 집단 | Historical | Prospective |
| --- | --- | --- |
| 전체 억제 | `review-baseline.json` | `review-prospective.json` |
| Digest 부분 제외 | `review-projection-baseline.json` | `review-projection-prospective.json` |

각 항목은 `target`, event ID/hash, 전체 입력·판정, `visibleFields`, `omittedFields`를
제공합니다. `omittedFields`에는 제외한 필드마다 before/after 값과 판정 종류·이유가
들어갑니다. 집단별 300건은 같은 hash 순서로 선정하며 새 이벤트 유입으로 표본이
바뀌면 현재 표본을 기준으로 검토 완료 수를 다시 계산합니다. reviewer, verdict, rationale을 자동 생성하지 않습니다.
독립 검토 결과는 다음 형식으로 별도 JSON 파일에 기록합니다.

```json
[
  {
    "eventId": 123,
    "target": "digest_projection",
    "reviewer": "REVIEWER",
    "verdict": "acceptable",
    "rationale": "판정 근거"
  }
]
```

`target`은 `event_suppression` 또는 `digest_projection`입니다. 기존 전체 억제 검토
입력과의 호환을 위해 생략하면 `event_suppression`으로 처리합니다. 부분 제외 검토에는
`digest_projection`을 명시합니다. 실제 결정과 집단이 다르면 거부합니다.
verdict는 `acceptable`, `false_negative`, `uncertain` 중 하나입니다.
운영자가 이 파일을 해당 evidence 디렉터리에 놓은 뒤 같은 고정 bundle로 입력합니다.
잘못된 ID·누락 필드·중복 ID가 있으면 파일 전체를 롤백합니다.

```bash
docker exec lawcast-notification-shadow node /observer/observer.cjs \
  /source/lawcast.db /evidence review /evidence/reviews.json
```

## 기존 관측 이력을 보존한 업그레이드

새 bundle은 새 timestamp 디렉터리에 전송합니다. `manifest.json`의 `sourceHashes`에
정책과 consultation helper 해시를 기록하고 bundle·설치기·업그레이드기·manifest를
`SHA256SUMS`로 검증합니다. 기존 관측기와 정책/helper 해시가 같아야 합니다.

```bash
sh <new-run>/upgrade.sh <new-run> <previous-observer-sha256>
```

소스 `scripts/upgrade-notification-shadow.sh`는 기존 관측기만 중지한 다음 SQLite
backup API로 증거 DB를 새 디렉터리에 복사합니다. 새 bundle의 `upgrade PREVIOUS_SHA256`
모드는 복사본의 **모든 저장 입력**을 다시 판정하고 기존 `result_json`과 정확히 같을
때에만 fingerprint를 교체합니다. 하나라도 달라지면 메타데이터를 롤백합니다.
정책 의미 변경에는 이 경로를 사용하지 말고 새 cohort를 시작합니다.

초기 high-water·시작 시각·관측 시각·결정·cursor·검토 라벨은 보존합니다. 이전 review
테이블에는 `target=event_suppression`을 추가합니다. 새 digest 통계와 표본은 이미
저장한 입력·판정에서도 계산되므로 기존 prospective 이력을 historical로 바꾸거나
새 표본을 인위적으로 만들지 않습니다. `previousFingerprint`와 `observerUpgradedAt`이
관측기 교체 이력을 나타냅니다.

이전 컨테이너는 `lawcast-notification-shadow-previous-<new-timestamp>`로 이름만 바꿔
중지 상태로 보존합니다. 새 관측기가 healthy가 되지 않으면 업그레이드기는 새
컨테이너를 중지·보존하고 이전 컨테이너의 이름과 실행 상태를 복구합니다.
성공 후 수동 복구도 새 관측기 중지 → 별도 이름으로 보존 → 이전 컨테이너 이름 복원
→ `docker start lawcast-notification-shadow` 순서입니다. 두 증거 디렉터리는 삭제하지
않습니다. 이전 관측기는 원래 cursor에서 그동안의 이벤트를 따라잡습니다.

## 중지와 복구

observer만 중지하려면 `docker stop lawcast-notification-shadow`를 실행합니다.
증거를 지우지 않습니다. `docker start lawcast-notification-shadow`는 마지막 원자적
cursor에서 재개합니다. 운영 앱이나 DB에는 적용한 정책·스키마 변경이 없으므로
앱 롤백이나 역마이그레이션은 필요하지 않습니다. source 복원·교체를 감지하면
cursor를 임의로 건너뛰지 말고 원인과 새 관측 cohort를 먼저 결정합니다.

## 정책이 달라지는 후보의 교체

정책/helper가 바뀌는 경우 `upgrade`로 기존 cohort를 재사용하지 않습니다.
[후보 v6 실측 분석](notification-compression-observation.md)처럼 새 timestamp
디렉터리와 새 evidence로 시작합니다. 이전 관측기를 중지·고유 이름으로 보존한 뒤
기존 installer를 새 디렉터리에 실행하며, 새 컨테이너가 healthy가 되기 전 실패하면
이전 컨테이너 이름을 복원해 재시작합니다. 기존 증거를 덮어쓰거나 삭제하지 않습니다.

새 run의 시작 시각·initialHighWater·fingerprint가 독립적인지 확인하고 기존 run의
prospective 수를 새 run의 관측 수로 합산하지 않습니다. 교체 전후 운영 앱 컨테이너의
ID·image·시작 시각·restart count를 대조하며 변경 알림 실측기 외에는 재시작하지 않습니다.
