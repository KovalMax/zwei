import {Component} from '@angular/core';

@Component({
    standalone: false,
    selector: 'app-loading-spinner',
    templateUrl: '../../../assets/zwei-app-icon.svg',
    host: {role: 'status', 'aria-label': 'Loading'},
    styleUrls: ['./loading-spinner.component.css']
})
export class LoadingSpinnerComponent {
}
