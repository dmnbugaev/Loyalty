# Loyalty

Программа лояльности: начисление и списание баллов, уровни участников, вознаграждения. Глоссарий фиксирует канонические термины домена — английское имя используется в коде, русское — в обсуждении.

## Language

**Member** (участник):
Клиент, участвующий в программе лояльности и имеющий баланс Points.
_Avoid_: user, customer, client

**Points** (баллы):
Единица ценности, которую Member получает за действия в программе и тратит на Reward.
_Avoid_: bonuses, balls

**Balance** (баланс):
Текущая сумма доступных Points у конкретного Member.
_Avoid_: score, total

**Accrual** (начисление):
Событие увеличения Balance Member по правилам программы.
_Avoid_: earning, top-up, bonus

**Redemption** (списание):
Событие обмена Points на Reward; уменьшает Balance.
_Avoid_: spending, burn, write-off

**Reward** (вознаграждение):
То, на что Member обменивает Points: скидка, купон, подарок.
_Avoid_: prize, gift, benefit

**Tier** (уровень):
Статус Member, определяющий условия начисления и доступные Reward.
_Avoid_: level, rank, status

**Program** (программа):
Набор правил, по которому начисляются Points, назначаются Tier и выдаются Reward.
_Avoid_: loyalty system, project
