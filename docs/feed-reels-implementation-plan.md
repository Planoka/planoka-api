# Plan d’implémentation — Fil personnalisé et Reels Planoka

## Problème et approche

Faire évoluer l’API Planoka (NestJS, Prisma, PostgreSQL, Redis) vers un fil paginé à trois pools et un flux Reels basé sur les plans existants, sans entité Reel distincte ni rupture des clients déjà intégrés. Ce document décrit l’architecture et les étapes de livraison; les changements backend sont implémentés dans ce dépôt, tandis que les clients restent à intégrer dans leurs dépôts respectifs.

Principes retenus :

- Conserver les plans comme objet métier commun au fil, aux Reels et à la modération.
- Ajouter un modèle `PlanMedia` normalisé comme source unique des médias; conserver les colonnes `Plan.images` et `Plan.videoUrl` inutilisées jusqu’à une migration de nettoyage ultérieure.
- Faire évoluer `/api/feed/recommended` en gardant sa représentation actuelle (liste de plans) et en ajoutant pagination/session et propriétés additives.
- Étendre `UserEvent` aux surfaces et signaux Reels, en conservant les types et données historiques.
- Livrer les nouvelles expériences derrière des feature flags et prévoir un retour aux comportements précédents.

## 1. Analyse de l’existant

### État actuel

- **Données** — [prisma/schema.prisma](../prisma/schema.prisma)
  - `Plan` contient `images String[]`, `videoUrl String?`, les compteurs d’interactions, `status`, `isFeatured`, ville et coordonnées. Il n’existe pas de modèle `PlanMedia`; les médias n’ont ni ordre/métadonnées structurés ni état de traitement.
  - `PlanStatus` expose `PENDING`, `ACTIVE`, `REJECTED`, `ARCHIVED`, correspondant aux statuts en attente, actif, rejeté et archivé.
  - `UserInterest`, `Follow`, `Favorite`, `Boost`, `Comment`, `UserEvent` et `Report` existent déjà. `Follow` possède une unicité sur le couple follower/following.
  - `UserEvent` n’a aujourd’hui que `eventType` (VIEW, BOOST, FAVORITE, SHARE, COMMENT), `durationSeconds`, utilisateur, plan et date. Il ne contient pas la surface, la session, la durée regardée en millisecondes, la position du média ni l’origine dans le fil.
  - Les index existants couvrent notamment statut/date de création, auteur, ville, coordonnées, événements par utilisateur/type et plan. Il n’y a pas d’index reels ni de tables de configuration, d’affinité implicite ou de métriques Reels.
  - Il n’y a actuellement aucun dossier `prisma/migrations` dans l’arborescence inspectée; le projet expose une commande `db:push`. La stratégie de cette release conserve cette approche.
- **Plans et médias** — [src/modules/plans/plans.service.ts](../src/modules/plans/plans.service.ts), [src/modules/plans/dto/create-plan.dto.ts](../src/modules/plans/dto/create-plan.dto.ts), [src/modules/plans/dto/update-plan.dto.ts](../src/modules/plans/dto/update-plan.dto.ts), [src/modules/media/media.controller.ts](../src/modules/media/media.controller.ts), [src/modules/media/media.service.ts](../src/modules/media/media.service.ts)
  - La création/modification accepte des URLs d’images ou une URL vidéo. Le service rejette la présence simultanée d’images et de vidéo lorsque les deux sont données dans la même requête.
  - Cette vérification n’est pas une validation complète de l’état final lors d’une modification partielle : le service doit comparer le média résultant, pas seulement les champs fournis.
  - L’upload utilise Cloudinary (`resource_type: auto`) et retourne actuellement `url` et `publicId`. Le contrôleur rejette les MIME types qui ne commencent pas par `image/` ou `video/`; aucune limite applicative explicite de taille, dimension ou durée n’apparaît ici.
  - La suppression Cloudinary prend une liste de `publicIds`. Aucun webhook Cloudinary de fin de traitement n’est présent.
- **Fil recommandé** — [src/modules/feed/feed.controller.ts](../src/modules/feed/feed.controller.ts), [src/modules/feed/feed.service.ts](../src/modules/feed/feed.service.ts)
  - `GET /api/feed/recommended` est authentifié et renvoie les 20 meilleurs plans `ACTIVE` des 30 derniers jours. Le score actuel est une fraîcheur linéaire, une popularité basée sur favoris/boosts/commentaires, un bonus fixe d’intérêt et un bonus de ville de 20 %.
  - La sélection ne sépare pas les candidats en pools, n’exclut pas les plans de l’auteur, ne suit pas les éléments déjà vus et n’a ni pagination ni session.
  - Le résultat final est mis en cache 600 secondes sous `feed:recommended:<clerkId>`.
  - `GET /api/feed/top` expose publiquement les 20 plans actifs récents les plus boostés, mis en cache sous `feed:top_weekly`. Cette route est à conserver sans changement fonctionnel.
  - `POST /api/admin/feed/refresh` supprime les clés `feed:recommended:*` avec `KEYS`. La nouvelle invalidation ne devra pas dépendre d’un scan bloquant de Redis.
- **Événements et interactions** — [src/modules/events/events.service.ts](../src/modules/events/events.service.ts), [src/modules/events/dto/create-event.dto.ts](../src/modules/events/dto/create-event.dto.ts), [src/modules/interactions/interactions.service.ts](../src/modules/interactions/interactions.service.ts)
  - `POST /api/events` enregistre un type et un `planId`; les types autorisés sont limités à l’enum courant et aucun `durationSeconds` n’est transmis par ce DTO.
  - Les favoris et boosts créent/suppriment leurs lignes métier; le boost ajuste `boostsCount`, le partage incrémente `sharesCount`. Ces actions ne sont pas toutes répercutées dans `UserEvent`. Le commentaire est lui aussi une entité dédiée.
  - Les métriques Reels devront donc distinguer les événements de lecture et les compteurs d’interaction du plan, sans supposer que les compteurs actuels représentent les signaux de visionnage.
- **Redis et conventions** — [src/redis/redis.service.ts](../src/redis/redis.service.ts), [src/modules/admin/admin.controller.ts](../src/modules/admin/admin.controller.ts)
  - Redis fournit des opérations JSON avec TTL et est dégradable sans cache pour le fil. Les opérations admin utilisent aussi un verrou Redis partagé.
  - Les clés utilisent actuellement les préfixes `feed:*` et `queue:*`. La couche Redis n’expose pas de primitives Set dédiées; elles devront être ajoutées ou encapsulées pour le registre des plans vus.
- **Validation, réponses et tests** — [src/main.ts](../src/main.ts), [src/common/filters/http-exception.filter.ts](../src/common/filters/http-exception.filter.ts), [src/common/interceptors/response.interceptor.ts](../src/common/interceptors/response.interceptor.ts), [src/modules/auth/clerk.guard.ts](../src/modules/auth/clerk.guard.ts)
  - Le préfixe global est `/api`; Swagger est exposé sous `/docs`. Les routes privées utilisent le guard global Clerk/JWT et les routes publiques sont marquées `@Public()`.
  - Les DTOs utilisent principalement `class-validator`/`class-transformer` via la `ValidationPipe` globale (`whitelist`, `transform`). Une enveloppe de succès `{ success, data, timestamp }` et une enveloppe d’erreur `{ statusCode, error, message, path, timestamp }` sont appliquées.
  - Les tests actuels sont surtout unitaires Nest/Jest; il existe des tests admin, auth, Redis et un test e2e applicatif. Il n’existe pas de tests feed/reels dédiés.
- **Administration** — [src/modules/admin/admin.controller.ts](../src/modules/admin/admin.controller.ts), [src/modules/admin/admin.service.ts](../src/modules/admin/admin.service.ts)
  - Le contrôleur admin est protégé par `RolesGuard` et `@Roles('ADMIN')`. Il fournit déjà la modération des plans et certains KPIs, mais aucune configuration du fil ou métrique Reels.
- **Clients** — Le dépôt inspecté est l’API seule. Les changements mobiles Expo et dashboard Next.js sont donc spécifiés comme checklist d’intégration, pas comme modifications de code dans ce dépôt.

### Contradictions avec les hypothèses fournies

1. Il n’y a pas de `PlanMedia`; il faut migrer `images[]`/`videoUrl` sans rupture, et traiter les plans historiques qui auraient éventuellement les deux.
2. Le fil n’est pas paginé et met en cache la page finale pendant 10 minutes, ce qui doit être remplacé pour la nouvelle version fonctionnelle.
3. Le suivi des favoris/boosts/partages/commentaires n’alimente pas un journal événementiel complet; les événements et les compteurs actuels ne suffisent pas pour calculer les taux Reels.
4. Les catégories masquées et les comptes bloqués n’existent pas dans le modèle actuel.
5. L’upload Cloudinary est immédiat du point de vue du service et aucun état `PROCESSING/READY/FAILED` ni callback de traitement n’est géré.
6. La validation image/vidéo du DTO ne garantit pas l’exclusivité des médias lors d’une modification partielle ni l’uniformité de l’ordre des photos.

## 2. Analyse des écarts

### A — Fil personnalisé avec ratios

| Besoin | Existant | Travail prévu |
|---|---|---|
| Pools INTEREST/FOLLOWING/DISCOVERY | Un seul ensemble de candidats | Construire les trois pools séparément, avec ratio configurable |
| Fenêtres 7/14/30 jours | Fenêtre fixe de 30 jours | Élargir progressivement jusqu’à obtenir assez de candidats |
| Affinité explicite et implicite | Intérêts explicites seulement | Ajouter une affinité dérivée des événements et une préférence de masquage de catégorie |
| Exclusions et seen set | Pas d’exclusion par auteur ni d’état de lecture | Exclure auteur, plans vus par session, plans non actifs et catégories cachées |
| Score exponentiel avec jitter | Score linéaire fixe | Ajouter demi-vie, poids/config, score de popularité logarithmique et jitter déterministe |
| Pagination stable, ordre contraint | Absente | Session de feed, quotas, répartition, shuffle à seed déterministe |
| Cache par candidats | Cache de la page assemblée | Mettre en cache des pools de candidats, jamais la page finale |
| Paramètres modifiables sans redéploiement | Aucun modèle de configuration | Ajouter une configuration persistée et des routes admin |
| Top hebdomadaire public | Présent | Le conserver inchangé |

### B — Reels de plans vidéo ou photos

| Besoin | Existant | Travail prévu |
|---|---|---|
| Format de Reel, durée, état de disponibilité | Pas de métadonnées dédiées | Ajouter les champs d’éligibilité au plan |
| Médias ordonnés et métadonnées de lecture | URLs seules | Modèle `PlanMedia` et traitement Cloudinary |
| Calcul d’éligibilité partagé | Vérification incomplète à la mise à jour | Fonction métier pure recalculée par toute modification média et webhook |
| Flux Reels avec viewer state | Absent | Nouveau module/endpoint et payload player-ready |
| Classement watch-based par format | Aucun signal de lecture suffisant | Événements enrichis, métriques agrégées et scoring séparé |
| Lancement progressif | Absent | Cohorte initiale et état d’élargissement par plan |
| Seen set partagé feed/Reels | Absent | Set par utilisateur et session commun aux deux surfaces |
| Modération | Modération de plans générique | Ajouter filtre de format et KPI, sans nouvelle entité modérable |

## 3. Modèle de données et stratégie de migration

### Changements Prisma proposés

1. **Enums**
   - `ReelFormat`: `NONE`, `VIDEO`, `PHOTOS`.
   - `PlanMediaType`: `VIDEO`, `PHOTO`.
   - `MediaProcessingStatus`: `PROCESSING`, `READY`, `FAILED`.
   - `UsageSurface`: `FEED`, `REELS`, `MAP`, `SEARCH`.
   - Étendre `EventType` avec `IMPRESSION`, `COMPLETE`, `REPLAY`, `SKIP`, `PLAN_CLICK`, `SLIDE_ADVANCE`, en conservant les valeurs historiques.

2. **`Plan`**
   - Ajouter `reelFormat ReelFormat @default(NONE)`, `showInReels Boolean @default(true)`, `reelDurationMs Int?`, `reelReadyAt DateTime?`.
   - Ajouter l’index de sélection `(status, reelFormat, reelReadyAt)` demandé. Évaluer aussi un index composite avec `showInReels` si les mesures confirment son utilité.
   - Ne supprimer aucune colonne dans cette release. Garder `images` et `videoUrl` dans le schéma mais ne plus les lire ni les écrire dans le code applicatif; leur suppression sera une migration de nettoyage ultérieure, après vérification de la fonctionnalité.

3. **`PlanMedia`**
   - Champs recommandés : `id`, `planId`, `type`, `position`, `url`, `publicId?`, `width?`, `height?`, `durationMs?`, `streamUrl?`, `posterUrl?`, `processingStatus`, `createdAt`, `updatedAt`.
   - Relation cascade avec `Plan`; unicité `(planId, position)` et index `(planId, position)`, plus index sur `publicId` si utilisé pour les callbacks Cloudinary.
   - Une seule vidéo par plan; plusieurs photos ordonnées. Une copie SQL ponctuelle crée les lignes correspondantes à partir des URLs historiques.

4. **Préférences et affinités**
   - `UserCategoryPreference` unique `(userId, categoryId)`, avec état `hidden` et dates de création/modification, pour matérialiser les catégories masquées.
   - `UserCategoryAffinity` unique `(userId, categoryId)`, avec score normalisé, volume/signaux de calcul et `updatedAt`, recalculable depuis les événements. Cette table évite une analyse coûteuse de tous les événements à chaque requête.
   - Aucun modèle de blocage d’utilisateur n’existant, le plan n’ajoute pas le blocage; il réserve un point d’extension si une fonctionnalité dédiée est décidée.

5. **`UserEvent`**
   - Ajouter `surface` nullable durant la transition historique, `watchMs`, `durationMs`, `mediaIndex`, `sessionId`, `feedSource` et un identifiant client d’idempotence (`clientEventId` nullable).
   - Conserver `durationSeconds` pour compatibilité historique; les nouveaux clients utilisent les champs millisecondes.
   - Unicité `(userId, clientEventId)` pour rendre les batchs rejouables. Indexer `(surface, eventType, createdAt)`, `(planId, surface, createdAt)` et `(userId, sessionId, createdAt)` après validation par EXPLAIN.
   - Ajouter les événements de lecture avec une surface explicite; ne pas réinterpréter silencieusement les événements historiques incomplets.

6. **Agrégats et lancement**
   - `ReelMetric` par plan (et éventuellement format si une évolution de format ne doit pas mélanger les métriques) avec impressions, complétions, sommes de ratios/durées, replays, skips, clics détails, partages, favoris, boosts, et dates de mise à jour.
   - `ReelLaunch` par plan : phase de lancement, taille de cohorte cible, compteurs d’exposition, dates et état de décision d’élargissement. Stocker les cohortes ciblées de manière réexécutable (table de membres dédiée ou références d’événements d’impression); la stratégie retenue doit empêcher de resservir le même plan à la même cohorte.
   - Les métriques Reels restent distinctes de `boostsCount`, `sharesCount` et des compteurs de popularité existants.

7. **Configuration admin**
   - Table `FeedConfiguration` singleton/versionnée avec document JSON validé côté service, `updatedById`, `createdAt`, `updatedAt`.
   - Le document contient les ratios feed/Reels, les poids et demi-vies des scores, `MIN_PHOTOS`, quotas minimaux par format, paramètres de lancement, limites et feature flags. Une validation stricte garantit des ratios de pool dont la somme vaut 100, des nombres bornés et une configuration complète avant publication.
   - Cache Redis versionné; une modification incrémente la version de configuration et invalide logiquement les candidats mis en cache.

### Stratégie DB simplifiée

- La base contient des données de test et continuera de recevoir des plans et du contenu pendant les tests. Ne pas prévoir de reset de base, de seed script, de procédure baseline avec données, de backfill complet/reprenable ni d’exigence de sauvegarde DB pour cette release.
- Appliquer uniquement des changements additifs : nouveaux enums, champs `Plan` (`reelFormat`, `showInReels`, `reelDurationMs`, `reelReadyAt`), table `PlanMedia`, nouvelles colonnes `UserEvent` et index. Aucune colonne n’est supprimée dans cette release. Les autres tables additives de configuration et d’agrégation décrites ci-dessus restent nécessaires aux fonctionnalités prévues.
- Après création du schéma, exécuter une seule copie SQL ponctuelle, dans une migration SQL ou un script temporaire :
  - créer une ligne `PlanMedia` de type `PHOTO` pour chaque élément `Plan.images[]`, avec une position correspondant à son index dans le tableau;
  - créer une ligne `PlanMedia` de type `VIDEO` pour chaque valeur `Plan.videoUrl`;
  - appliquer les règles de `computeReelFormat` aux médias copiés : les photos existantes sont `READY` et produisent `PHOTOS` si leur nombre atteint `MIN_PHOTOS`; les plans éligibles reçoivent `reelReadyAt`, les autres restent `NONE` avec `reelReadyAt=NULL`; les vidéos restent `PROCESSING` et le plan reste `NONE` jusqu’à confirmation du traitement `READY`;
  - repérer les plans qui ont à la fois des images et une vidéo, les lister dans le rapport d’exécution, les laisser avec `reelFormat=NONE` et ne pas les rendre éligibles aux Reels.
- Cette copie est une opération unique, sans outil de dry-run, reprise par lots ou suivi de backfill. Le code applicatif utilisera exclusivement `PlanMedia` après cette opération : aucune lecture ni écriture de `Plan.images`/`Plan.videoUrl`. Les colonnes historiques restent dans le schéma, inutilisées, jusqu’à une migration de nettoyage après vérification de la fonctionnalité.
- Conserver pour cette release la gestion de schéma actuelle du projet (`db push` ou migrations). Recommander le passage aux migrations versionnées avant le lancement public; ne pas imposer de baseline pour cette release.

## 4. Découpage backend par module/fichier

| Module / fichiers | Travail | Dépendances |
|---|---|---|
| `prisma/schema.prisma`, gestion de schéma actuelle et SQL ponctuel | Enums, relations, index et tables décrits ci-dessus; copier une fois les anciens médias et rapporter les plans mixtes | Stratégie DB additive et règles `computeReelFormat` |
| `src/modules/plans/dto/create-plan.dto.ts`, `update-plan.dto.ts`, nouveau DTO média | Validation des tableaux, ordre, type/métadonnées; validation de l’état final pour empêcher image + vidéo | `PlanMedia` et règles serveur |
| `src/modules/plans/plans.service.ts` | Utiliser exclusivement `PlanMedia`, recalcul unique d’éligibilité, invalidation feed, permissions et changements média | Schéma additif, MediaService, FeedService |
| `src/modules/media/media.controller.ts`, `media.service.ts`, `media.module.ts` | Retourner métadonnées upload de façon additive, limites de fichier explicites, URL de streaming/poster, webhook Cloudinary et signature | Configuration Cloudinary et endpoint public signé |
| `src/modules/reels/*` (module, contrôleur, service, DTOs) | Feed Reels, session/seen, viewer state, payload player-ready, événements batch | Modèle, Redis et FeedService partagé |
| `src/modules/feed/feed.controller.ts`, `feed.service.ts`, nouveau `feed-scoring.service.ts`/algorithme pur et DTO de query | Pools, pagination, session, quotas, shuffle reproductible, cache de candidats et source par item | Config, préférences, affinités, set Redis |
| `src/modules/events/events.controller.ts`, `events.service.ts`, `dto/create-event.dto.ts`, nouveau DTO batch | Compatibilité endpoint événement courant, validation batch, idempotence et persistance des événements enrichis | Colonnes `UserEvent` |
| `src/modules/reels/reel-metrics.service.ts` ou `src/modules/analytics/*` | Agrégation par plan et format, taux, métriques admin; éviter l’incrémentation de compteurs Plan pour les événements watch | Volume attendu, choix de rétention |
| `src/modules/admin/admin.controller.ts`, `admin.service.ts`, DTOs | Lire/éditer la configuration validée, filtrer la liste de modération par format, ajouter KPI reels | Modèle `FeedConfiguration`, métriques |
| `src/redis/redis.service.ts` | Primitives sûres de Set, TTL, invalidation/version, génération session; éviter `KEYS` sur gros volumes | Redis |
| `src/modules/auth/*` | Réutiliser les guards existants; webhook Cloudinary public mais vérifié; pas d’accès public accidentel aux routes feed utilisateur | Signature Cloudinary |
| `src/app.module.ts`, modules, `package.json` | Enregistrer modules et config; ajouter `@nestjs/schedule` uniquement si les tâches planifiées sont validées comme stratégie opérationnelle | Jobs et cadence |
| `src/modules/feed/*.spec.ts`, `src/modules/reels/*.spec.ts`, `src/modules/events/*.spec.ts`, `test/*.e2e-spec.ts` | Tests unités, intégration et non-régression | API et modèles livrés |

**Tâches planifiées :** agréger les événements bruts vers `ReelMetric` en lots bornés, recalculer les affinités par utilisateur actifs et préchauffer un petit nombre de pools pour les utilisateurs actifs récents. Elles doivent être idempotentes, verrouillées entre instances, observables et désactivables. Si le déploiement ne supporte pas de scheduler applicatif fiable, exécuter ces commandes via le planificateur externe de la plateforme plutôt que démarrer un cron par instance sans coordination.

## 5. Contrat API

Toutes les routes conservent le préfixe `/api`, les réponses succès sont enveloppées par l’intercepteur global et les erreurs par le filtre global. Les exemples ci-dessous montrent le contenu métier de `data`.

### Fil personnalisé — évolution compatible

`GET /api/feed/recommended`

- Authentification : bearer Clerk/JWT requise.
- Query : `page` (1 par défaut), `limit` (20 par défaut et plafonné), `sessionId` (optionnel), `refresh` (booléen).
- `refresh=true` commence une nouvelle session; en son absence un `sessionId` fourni est réutilisé. Si aucun identifiant n’est fourni, le serveur en crée un.
- Réponse métier : conserver une liste de plans (forme actuelle), avec champs additifs `source: INTEREST|FOLLOWING|DISCOVERY`. Renvoyer l’identifiant de session dans `X-Feed-Session-Id`; documenter l’entête dans Swagger. Un tableau vide signifie qu’il n’y a plus de plans dans la session.
- Erreurs : 400 paramètres invalides ou session invalide; 401 token absent/invalide; 503 uniquement si une dépendance obligatoire au mode configuré (p. ex. DB) est indisponible.
- La route garde son URL et sa forme de liste; la nouvelle sélection est introduite derrière flag. `GET /api/feed/top` reste inchangé.

### Reels feed

`GET /api/reels/feed?limit=8&sessionId=<id>`

- Authentification : utilisateur connecté, nécessaire au `viewerState` et aux préférences.
- Le client utilise une session Reels distincte de celle du fil (`planoka_reels_session_id`) afin que l’historique de plans vus du feed n’épuise pas Reels.
- Chaque item contient `planId`, `reelFormat`, `media[]` (`url`, `type`, `width`, `height`, `posterUrl`, `streamUrl`, `durationMs`), titre, ville, catégories, auteur, compteurs, `viewerState { boosted, favorited }`, `source`.
- La réponse HTTP est enveloppée par l’intercepteur dans `{ success, data, timestamp }`; `data.items[].media[].url` est l’URL originale, tandis que `streamUrl` peut être HLS. Le client web choisit une rendition MP4 pour `<video>` natif et fournit un poster.
- N’inclure que plans `ACTIVE`, `showInReels=true`, format différent de `NONE` et contenu média `READY`.
- Erreurs : 400 limite/session invalide; 401 non authentifié; aucun candidat => tableau vide.

### Batch événements Reels

`POST /api/reels/events`

- Authentification : utilisateur connecté.
- Body : `{ events: [{ clientEventId, planId, type, sessionId, watchMs?, durationMs?, mediaIndex?, source? }] }`; validation de la taille maximale du lot, UUID/identifiants, enum, bornes temporelles et index.
- Réponse : `{ accepted, duplicates, rejected? }`. Les événements valides sont idempotents via `clientEventId`; les entrées invalides sont rapportées sans fausse réponse de succès global.
- Erreurs : 400 lot vide/trop grand ou structure invalide; 401 non authentifié; 404 plan inconnu selon la politique retenue.

### Médias et plans

- `POST /api/upload` reste compatible : `url` et `publicId` sont conservés, métadonnées de média et état de traitement ajoutés au résultat. Authentification existante conservée.
- `POST /api/upload/delete` conserve son comportement.
- `POST /api/plans` et `PATCH /api/plans/:id` conservent leur compatibilité HTTP; les anciens champs média éventuellement envoyés sont convertis en `PlanMedia` et ne sont jamais persistés dans les colonnes historiques. Les réponses peuvent exposer les alias historiques calculés depuis `PlanMedia` si nécessaire à la compatibilité des clients. DTO/service valide toujours l’état final exclusif vidéo/photos et recalculent le format/durée.
- Aucun endpoint d’édition séparé n’est nécessaire si le DTO de modification expose l’ajout, la suppression et le réordonnancement de manière atomique; la décision doit être confirmée à la conception API mobile.

### Webhook de traitement

`POST /api/webhooks/cloudinary`

- Route publique au sens du guard mais signature Cloudinary obligatoire et vérifiée; aucune confiance dans le seul statut HTTP.
- Sur callback vidéo traité, met à jour métadonnées (`streamUrl`, poster, dimensions, durée), état `READY`/`FAILED`, puis recalcule l’éligibilité et invalide les candidats.
- Réponse idempotente; 400 signature/payload incorrects; 200 pour callback valide déjà traité.

### Administration

- `GET /api/admin/feed/config` et `PATCH /api/admin/feed/config` : ADMIN uniquement; lecture/édition atomique, validation stricte et changement de version.
- `GET /api/admin/plans` : ajout query facultative `format=VIDEO|PHOTOS|NONE`, tout en gardant pagination/statut existants.
- `GET /api/admin/stats/reels` (ou KPI ajouté à une route stats existante) : plans éligibles, par format et état de traitement.
- Le tiroir détail admin réutilise la ressource plan et ses médias ordonnés; les compteurs Reels sont distincts.

## 6. Design Redis

| Clé | Valeur | TTL / invalidation |
|---|---|---|
| `feed:config:v{version}` | Configuration validée sérialisée | 5 min; version changée sur mise à jour admin |
| `feed:revision` | Révision globale des candidats | Incrémentée lors du refresh admin, modération/activation, changement de catégorie/média ou de config; version intégrée aux clés candidates |
| `feed:candidates:v2:{userId}:{pool}:{revision}:{configVersion}` | IDs candidats scorés, données minimales; pas de page finale assemblée | 3 min (configurable entre 2–5 min) |
| `feed:session:{userId}:{sessionId}:pools` | Snapshot des IDs de candidats par pool pour pagination stable; ce n’est pas une page finale | 30 min, aligné sur session |
| `feed:seen:{userId}:{sessionId}` | Set commun d’identifiants Plan vus via Feed ou Reels | 30 min renouvelé lors d’activité |
| `reels:candidates:{userId}:{sessionId}:{revision}:{configVersion}` | Candidats potentiels par pool/format, sans payload final de page | 2–5 min |
| `reels:launch:{planId}` | État bref de cohorte si utile; source durable PostgreSQL | TTL court, invalider à chaque élargissement |

Le contrôleur de refresh admin incrémente `feed:revision` au lieu d’appeler `KEYS`. Lors d’un changement isolé, l’ancienne clé devient inaccessible par version et expire naturellement. Ne jamais placer le token d’authentification ni des données personnelles non nécessaires dans ces caches.

Le premier appel avec `refresh=true` crée un `sessionId`; les pages suivantes utilisent la même session. Le client transmet le même identifiant entre Feed et Reels; les impressions acceptées ajoutent le `planId` au set partagé. La session garantit une sélection déterministe tant que son snapshot existe.

## 7. Algorithmes

### Pools du feed

```text
config <- configuration active validée
user <- préférences, ville, follows, catégories cachées, affinités
session <- créer si refresh ou absent; sinon réutiliser
seen <- Redis set (user, session)

si aucune préférence et aucun follow:
    pools <- tendances de ville, puis tendances globales
sinon:
    interest <- plans actifs dans intérêts explicites/implicites
    following <- plans actifs des auteurs suivis
    discovery <- plans populaires hors intérêts/catégories cachées,
                 adjacent d'abord puis global

pour chaque pool:
    augmenter fenêtre 7 -> 14 -> 30 jours jusqu'au quota candidat/cap
    exclure auteur courant, seen, plans non actifs et médias non disponibles
    score = fraîcheur exponentielle * (1 + bonus ville)
            + poidsPopularité * log(1 + 3*boosts + 2*favoris
                                    + 4*partages + commentaires)
            + poidsAffinité * affinité
            + jitter déterministe borné à ±10 %
    trier par score, puis par identifiant stable

prendre les quotas configurés 50/25/25
redistribuer les places manquantes vers INTEREST puis DISCOVERY
sélectionner un candidat par contraintes d’auteur/catégorie/pool
réordonner par shuffle seedé (userId + sessionId + page)
garder position 1 pour un candidat fort INTEREST/FOLLOWING
ne jamais mettre DISCOVERY en position 1
préférer DISCOVERY entre positions 3 et 5
ne pas dépasser 2 items consécutifs du même pool
ne pas avoir deux auteurs ou catégories identiques consécutifs
limiter à 2 plans par auteur sur une page
retourner source sur chaque item et mémoriser les plans exposés dans seen
```

Le seed doit rester identique pour une même page/session et le snapshot de candidats empêche qu’un changement de pool entre deux requêtes ne recompose arbitrairement la page suivante. Si les contraintes deviennent impossibles à satisfaire avec les candidats disponibles, elles sont relâchées dans un ordre explicite et journalisé (d’abord alternance de pool, puis catégorie/auteur consécutif); les exclusions de sécurité/statut et le plafond par auteur restent prioritaires.

Le score de fraîcheur utilise une décroissance exponentielle configurable (demi-vie initiale 60 h, comprise entre 48–72 h). Les poids et seuils sont réglables dans la configuration persistée.

### Reels

```text
computeReelFormat(plan):
    si plan a une vidéo:
        si vidéo.processingStatus != READY: retourner NONE
        retourner VIDEO
    si nombre de photos READY >= MIN_PHOTOS: retourner PHOTOS
    retourner NONE
```

Les photos sont prêtes dès que leurs métadonnées et URL sont persistées. La durée d’un Reel photos vaut `nombreDePhotos * duréeDiapoConfig` (3 s par défaut); la vidéo reprend la durée réelle Cloudinary. `reelReadyAt` correspond au moment où le format passe à un format éligible. Toute mise à jour média et tout callback appelle cette même fonction.

Le classement Reels :

- Calculer par format séparément la complétion, le ratio regardé moyen, les partages, favoris et clics plan avec lissage bayésien basé sur un prior configurable.
- Score initial proposé : `0.35*completion + 0.25*watchedRatio + 0.20*shares + 0.10*favorites + 0.10*planClicks`.
- Appliquer demi-vie de fraîcheur configurable (défaut 6 jours) et bonus de ville.
- Pénaliser un skip avant 2 secondes; ne pas pénaliser une impression sans lecture démarrée comme un skip.
- Construire les pools ratio 50/20/30 (intérêts/ville, following, discovery), puis respecter si possible un quota minimal VIDEO/PHOTOS par page.
- Appliquer le même interleaving seedé; ne pas répéter un plan dans la session et espacer un même auteur d’au moins cinq positions. Si un format est rare, redistribuer son quota au format disponible sans bloquer la page.

### Échantillon de lancement

Un plan éligible récent est affecté à une cohorte city/interests limitée (50–100 utilisateurs). `ReelLaunch` conserve l’état d’échantillon et les expositions. Une fois le seuil d’impressions atteint, le job compare complétion et engagement aux seuils configurés; succès élargit progressivement la diffusion, échec maintient ou arrête l’exposition selon la politique admin. Les seuils proposés et la taille de l’échantillon restent configurables.

## 8. Analytics et événements

- Le batch accepte `IMPRESSION`, `VIEW`, `COMPLETE`, `REPLAY`, `SKIP`, `PLAN_CLICK`, `SLIDE_ADVANCE`, ainsi que les types d’interaction existants; `surface` distingue FEED/REELS/MAP/SEARCH.
- Enregistrer `watchMs`, `durationMs`, `mediaIndex`, `sessionId`, `feedSource` et un identifiant idempotent lorsque disponibles. Les actions métier (favorite/boost/share/comment) sont confirmées par leurs routes existantes; ne pas compter deux fois une interaction envoyée à la fois par endpoint et analytics.
- Agréger par plan/format/période les impressions, completion rate, watched ratio moyen, replays, skips précoces, détail-clicks, partage/favori/boost et exposition d’échantillon.
- Mesures de produit : CTR et taux de favoris par pool, conversion discovery, complétion/ratio regardé par format, durée de session, longueur de session, D1/D7 retention.
- Prévoir déduplication batch, bornes pour éviter les durées impossibles, mesures de volume et politique de rétention des événements bruts avant mise en production.

## 9. Impact sur les autres clients (checklist uniquement)

### Application mobile Expo

- [ ] Lire les pages du fil avec `page`, `sessionId`, `refresh`, et envoyer les impressions de façon fiable.
- [ ] Réutiliser le même `sessionId` entre fil et Reels.
- [ ] Ajouter l’écran Reels et lecteur vidéo HLS, préchargement raisonnable, reprise/erreurs et slideshow photo.
- [ ] Envoyer les événements par lots; gérer retry idempotent et mode économie de données.
- [ ] Modifier le formulaire de création pour choix exclusif vidéo ou photos, aperçu Reels, ordre des photos et retrait/réordonnancement.
- [ ] Afficher `showInReels` comme option auteur; accepter les statuts de traitement en attente/échec.
- [ ] Conserver le fonctionnement des anciennes réponses et champs médias pendant la période de transition.

### Dashboard Next.js

- [ ] Page de configuration des ratios, poids, quotas, seuils et flags avec validation/somme des ratios.
- [ ] Filtre modération Video/Photos et aperçu du média dans le panneau détail.
- [ ] KPI « plans éligibles Reels » et états de traitement.
- [ ] Utiliser les nouveaux endpoints admin, autorisation ADMIN et messages d’erreur existants.

## 10. Stratégie de test

- **Unitaires** : score de fraîcheur/popularité, affinités, fenêtre adaptative, redistribution des quotas, seeded shuffle, contraintes d’interleaving, exclusions, cold start, `computeReelFormat`, durée photos/vidéo, mise à jour partielle vidéo↔photos, normalisation format et lissage bayésien.
- **Intégration** : nouveaux schémas/relations, copie SQL ponctuelle vérifiée sur des fixtures (photos ordonnées, vidéo, cas mixte), paginations avec seen set partagé, feed refresh, cache Redis absent/erreur, version de configuration, batch idempotent, métriques distinctes, autorisations admin, webhook Cloudinary valide/invalide et rejoué.
- **E2E/API** : réponse globale enveloppée, forme historique de `/feed/recommended`, top public inchangé, routes Reels, contrats Swagger, erreurs standardisées, compatibilité DTO ancien.
- **Cas limites** : nouvel utilisateur sans intérêts/follows; ville avec peu de plans; aucun candidat; tous les plans vus; plan créé/archivé pendant pagination; auteur courant; vidéo PROCESSING/FAILED; photos sous MIN_PHOTOS; suppression/réordonnancement; bascule vidéo vers photos; cohortes sans assez de mesures; répétition de batch; Redis indisponible.
- **Performance — objectifs à confirmer** : Feed/Reels p95 ≤300 ms en cache chaud et ≤700 ms en cache froid sur une charge de référence de 100 utilisateurs concurrents; budget cible ≤8 requêtes SQL/feed et zéro N+1. Tester volume d’événements batch et pagination avec jeux réalistes; vérifier les plans SQL via `EXPLAIN ANALYZE`.

## 11. Livraison par phases

Chaque phase est derrière un flag afin de désactiver son comportement indépendamment.

| Phase | Périmètre et dépendances | Critères d’acceptation | Effort | Rollback |
|---|---|---|---|---|
| 1 — Schéma, médias et éligibilité | Schéma additif selon la gestion actuelle, copie SQL ponctuelle vers `PlanMedia`, DTO exclusif, Cloudinary et recalcul; base des phases suivantes | Copie unique vérifiée sur fixtures; médias historiques chargés; plans mixtes rapportés et non éligibles | L | Désactiver les nouveaux parcours Reels; conserver schéma et données additives; ne pas relire les colonnes legacy |
| 2 — Fil à ratios | Config persistée, pools, scoring, pagination/session, seen set et invalidation; dépend phase 1 pour médias et cache | Ratios et exclusions testés; pages stables; `top` inchangé; métriques p95 cibles atteintes | L | Flag off => ancienne sélection/cache |
| 3 — Reels feed et événements | Endpoint Reels, viewer state, callback, batch événement, partage seen set; dépend phases 1–2 | Seuls plans actifs/prêts visibles; batch idempotent; vidéos non prêtes exclues | L | Désactiver endpoint/flag et conserver les événements déjà stockés |
| 4 — Ranking et lancement progressif | Agrégats, affinités, ranking par format, cohortes et jobs; dépend instrumentation phase 3 | Score lissé, seuils configurables, cohorte élargie uniquement après critères | L | Revenir au classement déterministe de base et arrêter les élargissements |
| 5 — Clients et configuration admin | API admin, filtre format, KPI, changements Expo/Next.js et retrait éventuel des champs historiques; dépend contrat stabilisé | Tests contractuels mobile/admin; ancien client fonctionne pendant la transition | M/L | Masquer les fonctions client et conserver chemins/colonnes legacy; retrait de colonnes reporté |

Ordre de déploiement : schéma additif → copie SQL ponctuelle des médias → application lisant/écrivant uniquement `PlanMedia` → flags/cohortes → clients compatibles → migration de nettoyage des colonnes historiques après vérification. La copie SQL n’est ni un backfill reprenable ni un processus exécuté au démarrage.

## 12. Risques et mesures

| Risque | Mesure |
|---|---|
| Temps SQL et volumétrie des candidats | Limites strictes, index basés sur plans réels, pools bornés, snapshot session, requêtes groupées et absence de N+1 |
| Incohérence caches/seen/session | TTL explicites, révisions de génération, session partagée, opérations Redis atomiques; fonctionnement dégradé explicite si Redis requis par une feature activée |
| Volume et coût des événements | Batch limité, idempotence, validation, agrégation asynchrone, rétention/archivage et alertes de volume |
| URL vidéo pas encore lisible/HLS | États `PROCESSING/READY/FAILED`, webhook signé idempotent, fallback poster et maintien du plan dans le fil standard |
| Migration des anciens médias | Copie SQL ponctuelle, rapport des cas mixtes, `PlanMedia` comme source unique; rollback par désactivation des parcours, sans fallback vers des colonnes que l’application n’utilise plus |
| Biais démarrage à froid/peu d’interactions | Fallback ville/global, lissage bayésien, pas de skip déduit d’une simple impression |
| Cohorte exposant trop peu ou trop largement | Limites configurables, seuil minimum d’impressions, progression graduelle et arrêt admin |
| Règles média divergentes entre clients | Validation serveur sur état résultant; client n’est jamais autorité sur `reelFormat` ou `processingStatus` |
| Incompatibilité de session entre versions de clients | Entête session documenté, champ de réponse additive si nécessaire, fallback première page et maintien de l’ancien format liste |
| Coûts Cloudinary/bande passante | Transcodage uniquement à la demande du produit, renditions HLS/poster contrôlées, limites upload et observation des coûts |

## 13. Questions ouvertes et hypothèses explicites

Les décisions déjà confirmées pour ce plan sont : `PlanMedia` avec transition legacy, évolution du endpoint feed existant et extension de `UserEvent`.

1. **Rétention des événements bruts** — Hypothèse : 90 jours en base active, métriques agrégées conservées; à confirmer selon coûts et obligations de données.
2. **Lancement progressif** — Hypothèse : cohorte initiale de 100 personnes (dans la plage 50–100), décision seulement après au moins 100 impressions; seuils initiaux proposés et entièrement configurables : complétion ≥35 % et engagement ≥8 %. À valider par produit.
3. **Quota de format Reels** — Hypothèse : au moins 1 vidéo et 1 Reel photos par page de 8 si disponibles; redistribuer immédiatement lorsqu’un format manque.
4. **Session** — Hypothèse : l’API génère un UUID de session retourné en `X-Feed-Session-Id`, réutilisé par le client entre surfaces et renouvelé avec `refresh=true`; TTL 30 minutes.
5. **Compatibilité du tableau paginé** — Hypothèse : garder un tableau de plans dans `data`, fournir la session par entête et laisser le client demander les pages successives jusqu’à obtenir un tableau vide ou un signal explicite de fin; vérifier l’ergonomie mobile avant de figer le contrat.
6. **Scheduler et métriques de performance** — Hypothèse : le déploiement dispose d’un scheduler coordonné; objectifs de test proposés : p95 300/700 ms warm/cold à 100 concurrents et ≤8 requêtes SQL. À confirmer avec l’infrastructure et les données de charge réelles.

Ces choix n’empêchent pas la préparation du plan; ils devront être confirmés ou ajustés avant les migrations et le gel du contrat API.

## Changelog

- 2026-12-14: Simplified DB strategy; additive-only migration, one-off media copy, legacy columns retained.
