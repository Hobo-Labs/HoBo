(declare-datatype TicketKey ((k_fleetId) (k_revision) (k_expires) (k_currency) (k_network) (k_plan) (k_fleet)))
(declare-datatype TicketValue ((omitted) (included (content Int))))
(define-sort TicketFields () (Array TicketKey TicketValue))
(define-fun vacant () TicketFields ((as const TicketFields) omitted))
(define-fun encoded ((p Payload)) TicketFields
 (let ((base @writes))
  (ite ((_ is approved) (authorization p))
   (store base k_fleet (included (details (authorization p)))) base)))
(define-fun reconstructed ((m TicketFields)) Payload
 (action (content (select m k_fleetId)) (content (select m k_revision))
  (content (select m k_expires)) (content (select m k_currency))
  (content (select m k_network)) (content (select m k_plan))
  (ite (= (select m k_fleet) omitted) none (approved (content (select m k_fleet))))))
(define-fun completeTicket ((m TicketFields)) Bool
 (and (distinct (select m k_fleetId) omitted) (distinct (select m k_revision) omitted)
  (distinct (select m k_expires) omitted) (distinct (select m k_currency) omitted)
  (distinct (select m k_network) omitted) (distinct (select m k_plan) omitted)))
