# Comptage des licences pour une banque désactivée

Une banque désactivée (`banks.deactivated = true`) bloque ses utilisateurs (code
d'erreur `user_deactivated`), mais ce blocage n'est pas destructif : les coffres
de ses utilisateurs restent en base, et la banque peut être réactivée à tout
moment. Les règles de comptage ci-dessous découlent directement de ce choix.

## 1. Les statistiques brutes transmises à l'ADV ne changent pas

Le statut envoyé par `sendStatusUpdate` (`src/helpers/serverStatus.ts`) à la
console ADV (upsignon-perso-server puis upsignon-adv-dashboard) continue de
compter les coffres d'une banque désactivée exactement comme avant :

- `nbVaults` (`getNbVaults`) : nombre total de coffres du serveur, toutes
  banques confondues, désactivées ou non.
- `statsByBank` (`getStatsByBank`) : `nb_users` par banque n'exclut pas les
  banques désactivées ; un champ `deactivated` est simplement ajouté pour que
  l'ADV puisse afficher le statut de la banque.
- `statsByReseller` (`getStatsByReseller`) : `nb_vaults` par groupe de banques
  compte toutes les banques du groupe, désactivées ou non. Un détail par
  banque (`banks[].nb_users`, `banks[].deactivated`) est ajouté pour permettre
  à l'ADV de recalculer un total facturable (cf. §2) sans fausser ce nombre
  brut.

Autrement dit : "le nombre de coffres remonte comme avant" côté pro-server,
quelle que soit l'activation de la banque.

## 2. Seul le total facturable (licences consommées) exclut les banques désactivées

C'est uniquement quand upsignon-adv-dashboard calcule la somme des licences
consommées (facturables) qu'une banque désactivée ne doit plus être comptée :

- pour le total d'un groupe de banques (reseller) ;
- pour le total consommé d'un client ayant une banque directe désactivée.

Ce filtrage se fait côté upsignon-adv-dashboard, à partir du détail par banque
transmis par `getStatsByReseller`/`getStatsByBank`, jamais en modifiant les
compteurs bruts ci-dessus.

## 3. La disponibilité de licence (création d'un coffre) continue de compter les banques désactivées comme consommées

`hasAvailableLicence` (`src/helpers/licenceCheck.ts`), appelée pour savoir si
une banque peut créer un nouveau coffre, compte volontairement les coffres de
**toutes** les banques (y compris désactivées) dans les pools de licences
(banque, revendeur, superadmin). On ne retire pas les coffres d'une banque
désactivée de ce calcul.

Raison : si on les excluait, réactiver une banque pourrait immédiatement la
mettre en dépassement de licences (ou permettre à d'autres banques du même
pool de consommer des licences qui seront réclamées par la banque réactivée).
En gardant ces coffres comptabilisés comme consommés en permanence, la
réactivation d'une banque ne peut jamais créer de dépassement surprise.
